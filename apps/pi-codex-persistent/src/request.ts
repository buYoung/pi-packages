import { astraInstructions, persistentInstructions } from "./prompts.js";
import { isRecord, TimingHistory } from "./timing.js";

// Pi can put a fixed effort before historical replies as well as at the end
// of the input. Keep any other settings carried by the same update.
function withoutEffortUpdates(input: unknown[]): unknown[] {
    const items: unknown[] = [];
    for (const item of input) {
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

const instructions = `${astraInstructions}\n\n${persistentInstructions}`;
const deadlineLabel = "\n\nWork deadline (UTC): ";

function isInstruction(item: unknown): boolean {
    if (
        !isRecord(item) ||
        item.role !== "developer" ||
        !Array.isArray(item.content) ||
        item.content.length !== 1
    ) {
        return false;
    }
    const block = item.content[0];
    if (
        !isRecord(block) ||
        block.type !== "input_text" ||
        typeof block.text !== "string"
    )
        return false;
    return (
        block.text === instructions ||
        block.text.startsWith(instructions + deadlineLabel)
    );
}

export class PersistentRequest {
    private timing = new TimingHistory();
    private userOrdinal: number | undefined;
    private initialParentId: string | undefined;

    reset(): void {
        this.timing = new TimingHistory();
        this.userOrdinal = undefined;
        this.initialParentId = undefined;
    }

    private addInstructions(input: unknown[], deadline: string): void {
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
        const text = deadline
            ? instructions + deadlineLabel + deadline
            : instructions;
        const message = {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text }],
        };
        const existing = input.findIndex(isInstruction);
        if (existing >= 0) input[existing] = message;
        else input.splice(users[this.userOrdinal] ?? input.length, 0, message);
    }

    observe(data: unknown): void {
        this.timing.observe(data);
    }

    transform(
        payload: unknown,
        route: "codex" | "openai",
        deadline: string,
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

        const input = withoutEffortUpdates(raw);
        const reasoning: Record<string, unknown> = isRecord(payload.reasoning)
            ? { ...payload.reasoning }
            : {};
        if (route === "codex") {
            this.addInstructions(input, deadline);
            reasoning.effort = "disabled";
            return { ...payload, reasoning, input };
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
        if (!parentId || parentId === this.initialParentId)
            this.addInstructions(input, "");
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
