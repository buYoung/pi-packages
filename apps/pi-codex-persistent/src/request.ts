import { CodexContext } from "./codex-context.js";
import { developerMessage, hostedInstructions } from "./prompts.js";
import { isRecord, TimingHistory } from "./timing.js";

// A retry may already contain our Codex context. Remove it before measuring
// replay offsets. Preserve Pi's other instructions and non-effort settings.
function prepareInput(input: unknown[], codex?: CodexContext): unknown[] {
    const items: unknown[] = [];
    for (const item of input) {
        const text = developerText(item);
        if (text && codex?.wasInjected(text)) continue;

        if (
            !isRecord(item) ||
            item.type !== "configuration_update" ||
            !isRecord(item.reasoning) ||
            !("effort" in item.reasoning)
        ) {
            items.push(item);
            continue;
        }
        const update = { ...item };
        const reasoning = { ...item.reasoning };
        delete reasoning.effort;
        if (Object.keys(reasoning).length) update.reasoning = reasoning;
        else delete update.reasoning;
        if (Object.keys(update).some((key) => key !== "type" && key !== "id"))
            items.push(update);
    }
    return items;
}

function developerText(item: unknown): string | undefined {
    if (
        !isRecord(item) ||
        item.role !== "developer" ||
        !Array.isArray(item.content) ||
        item.content.length !== 1
    ) {
        return;
    }
    const block = item.content[0];
    if (
        isRecord(block) &&
        block.type === "input_text" &&
        typeof block.text === "string"
    )
        return block.text;
}

export class PersistentRequest {
    private codex = new CodexContext();
    private timing = new TimingHistory();
    private userOrdinal: number | undefined;
    private initialParentId: string | undefined;

    reset(): void {
        this.resetWindow();
        this.timing = new TimingHistory();
        this.initialParentId = undefined;
    }

    resetWindow(): void {
        this.codex = new CodexContext();
        this.userOrdinal = undefined;
    }

    private taskStart(input: unknown[]): number {
        // Remember only the position of the task's user turn. Keep Pi's
        // leading tool declarations and the previous conversation intact.
        const users: number[] = [];
        for (const [index, item] of input.entries()) {
            if (isRecord(item) && item.role === "user") users.push(index);
        }
        if (
            this.userOrdinal === undefined ||
            users[this.userOrdinal] === undefined
        )
            this.userOrdinal = users.length - 1;
        return users[this.userOrdinal] ?? input.length;
    }

    observe(data: unknown): void {
        this.timing.observe(data);
    }

    transform(
        payload: unknown,
        route: "codex" | "openai",
        deadline: string,
        nowMs = Date.now(),
    ): unknown {
        if (
            !isRecord(payload) ||
            (payload.model !== undefined && payload.model !== "gpt-6.3-astra")
        )
            return;
        const raw =
            typeof payload.input === "string"
                ? [{ role: "user", content: payload.input }]
                : payload.input;
        if (!Array.isArray(raw)) return;

        const input = prepareInput(
            raw,
            route === "codex" ? this.codex : undefined,
        );
        const reasoning: Record<string, unknown> = isRecord(payload.reasoning)
            ? { ...payload.reasoning }
            : {};
        if (route === "codex") {
            reasoning.effort = "disabled";
            return {
                ...payload,
                reasoning,
                input: this.codex.prepare(
                    input,
                    this.taskStart(input),
                    deadline,
                    nowMs,
                ),
            };
        }

        delete reasoning.effort;
        const experimental: Record<string, unknown> = isRecord(
            reasoning.experimental,
        )
            ? reasoning.experimental
            : {};
        const persistent = isRecord(experimental.persistent)
            ? experimental.persistent
            : {};
        reasoning.experimental = {
            ...experimental,
            persistent: { ...persistent, deadline: "24h" },
        };

        const tools = Array.isArray(payload.tools) ? [...payload.tools] : [];
        if (!tools.some((tool) => isRecord(tool) && tool.type === "clock"))
            tools.push({ type: "clock" });
        // A retry from the original parent still needs the instructions;
        // continuations from a later response already have them in history.
        const parentId =
            typeof payload.previous_response_id === "string"
                ? payload.previous_response_id
                : undefined;
        if (this.userOrdinal === undefined) this.initialParentId = parentId;
        if (!parentId || parentId === this.initialParentId) {
            const start = this.taskStart(input);
            const present = input.some(
                (item) => developerText(item) === hostedInstructions,
            );
            if (!present)
                input.splice(start, 0, developerMessage(hostedInstructions));
        }
        const mode =
            payload.store !== false
                ? "stored"
                : parentId
                  ? "continuation"
                  : "replay";
        const request = {
            ...payload,
            reasoning,
            tools,
            input: this.timing.prepare(input, mode),
        };
        if (mode === "stored") return request;

        const include = Array.isArray(payload.include)
            ? [...payload.include]
            : [];
        if (!include.includes("reasoning.encrypted_content"))
            include.push("reasoning.encrypted_content");
        return { ...request, include };
    }
}
