import type {
    ContextWithSystemEvent,
    CustomEntry,
    ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
    observeRepository,
    type RepositoryObservation,
} from "../repositories.js";
import { branchExposure } from "../sources/exposure.js";
import { ORIGIN_ENTRY } from "../sources/session-sources.js";
import type { RuntimeHost } from "./runtime-host.js";
import { memoryToolNames, recallGuidelines } from "./tools.js";

const memoryRules = new Set(recallGuidelines.map((rule) => `- ${rule}`));

/** Pi replays past tool declarations. Hide them and their calls only in the outgoing request. */
function withoutMemory({ messages }: ContextWithSystemEvent) {
    const visible: typeof messages = [];
    for (const message of messages) {
        if (
            message.role === "toolResult" &&
            memoryToolNames.has(message.toolName)
        )
            continue;
        if (
            message.role === "custom" &&
            (message.customType === "pi-codex-memory.status" ||
                message.customType === "pi-codex-memory.error")
        )
            continue;
        if (message.role === "system") {
            const next = { ...message };
            if (next.toolsAdded)
                next.toolsAdded = next.toolsAdded.filter(
                    (tool) => !memoryToolNames.has(tool.name),
                );
            if (next.toolsRemoved)
                next.toolsRemoved = next.toolsRemoved.filter(
                    (tool) => !memoryToolNames.has(tool.name),
                );
            const rules = next.sections?.rules;
            if (rules)
                next.sections = {
                    ...next.sections,
                    rules: rules
                        .split("\n")
                        .filter((line) => !memoryRules.has(line))
                        .join("\n"),
                };
            visible.push(next);
        } else if (message.role === "assistant") {
            const content = message.content.filter(
                (part) =>
                    part.type !== "toolCall" || !memoryToolNames.has(part.name),
            );
            if (content.length === message.content.length)
                visible.push(message);
            else if (content.length) visible.push({ ...message, content });
        } else visible.push(message);
    }
    return { messages: visible };
}

/**
 * Follows Pi's session events: records where an interactive session began, starts and stops the
 * memory runtime's jobs, and adds memory to each request.
 */
export function registerSessionEvents(
    pi: ExtensionAPI,
    host: RuntimeHost,
): void {
    pi.on("session_start", async (_event, ctx) => {
        const memory = await host.get(ctx);
        const branch = ctx.sessionManager.getBranch();
        const origins = branch.filter(
            (entry): entry is CustomEntry =>
                entry.type === "custom" && entry.customType === ORIGIN_ENTRY,
        );
        if (ctx.mode === "tui" || ctx.mode === "rpc") {
            const hasHistory = branch.some(
                (entry) =>
                    (entry.type === "message" &&
                        entry.message.role !== "system") ||
                    entry.type === "compaction" ||
                    entry.type === "branch_summary",
            );
            // Earlier history may come from another checkout, so a binding observed after the
            // conversation began covers only what follows it.
            const binding = hasHistory ? "attached" : "session_start";
            if (!origins.length) {
                const repository = observeRepository(ctx.cwd, binding);
                pi.appendEntry(ORIGIN_ENTRY, {
                    version: 3,
                    isInteractiveRoot: true,
                    ...(repository ? { repository } : {}),
                });
            } else if (
                !origins.some(
                    (entry) =>
                        (
                            entry.data as
                                | { repository?: RepositoryObservation }
                                | undefined
                        )?.repository,
                )
            ) {
                // A conversation memory first saw outside a repository, or a fork of one.
                const repository = observeRepository(ctx.cwd, "attached");
                if (repository)
                    pi.appendEntry(ORIGIN_ENTRY, {
                        version: 3,
                        isInteractiveRoot: true,
                        repository,
                    });
            }
        }
        memory.prepareInjection();
        memory.start();
        host.showEvidence(memory, ctx);
    });
    // New input changes the current conversation; jobs for closed sessions are unaffected.
    pi.on("input", async () => {
        await host.current?.cancelCurrent();
        return { action: "continue" };
    });
    pi.on("message_start", (event) => {
        // Steering/follow-up messages enter a running loop without another before_agent_start.
        // Their delivery, not queueing, ends the answer in progress and starts a new request frame.
        if (event.message.role === "user") host.current?.prepareInjection();
    });
    pi.on("before_agent_start", async (_event, ctx) => {
        const memory = await host.get(ctx);
        memory.busy();
        memory.prepareInjection();
    });
    pi.on("context", async (event, ctx) => {
        const memory = await host.get(ctx);
        // Protect earlier external context before pruning/injection can fail on a
        // shared SQLite writer lock. Extraction independently retains this exposure.
        const earlierExposure = branchExposure(
            ctx.sessionManager.getBranch(),
            (id) => ctx.sessionManager.getEntry(id),
        );
        if (earlierExposure === "external")
            host.markRecall(memory, earlierExposure);
        let injection: string;
        try {
            injection = memory.injection();
        } catch {
            memory.recordInjection("");
            if (ctx.hasUI)
                ctx.ui.notify(
                    "Memory could not be added to this request, so it was skipped.",
                    "warning",
                );
            return;
        }
        memory.recordInjection(injection);
        host.showEvidence(memory, ctx);
        if (injection || earlierExposure)
            host.markRecall(memory, earlierExposure ?? "local");
        if (!injection) return;
        // Request-only user data: never persist, replace the system prompt, or grant authority.
        return {
            messages: [
                {
                    role: "user" as const,
                    content: [{ type: "text" as const, text: injection }],
                    timestamp: 0,
                },
                ...event.messages,
            ],
        };
    });
    pi.on("context_with_system", (event) => {
        if (!host.toolsEnabled) return withoutMemory(event);
    });
    pi.on("message_end", (event, ctx) => {
        const runtime = host.current;
        if (
            runtime &&
            host.toolsEnabled &&
            event.message.role === "assistant" &&
            event.message.stopReason === "stop"
        ) {
            runtime.reader.recordCitations(
                event.message.content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("\n"),
            );
            host.showEvidence(runtime, ctx);
            if (ctx.hasUI && runtime.reader.evidence().citations.invalid)
                ctx.ui.notify(
                    "A memory citation did not match what was read or shown in the memory summary, so it was not counted.",
                    "warning",
                );
        }
    });
    pi.on("agent_settled", () => {
        host.current?.settled();
    });
    pi.on("session_before_tree", async () => {
        await host.current?.cancelCurrent();
    });
    pi.on("session_tree", async (_event, ctx) => {
        const memory = await host.get(ctx);
        memory.settled();
        memory.prepareInjection();
    });
    pi.on("session_before_compact", async () => {
        await host.current?.cancelCurrent();
    });
    pi.on("session_compact", () => {
        host.current?.compacted();
    });
    pi.on("session_shutdown", async (_event, ctx) => {
        ctx?.ui?.setStatus?.("pi-codex-memory", undefined);
        await host.dispose();
    });
}
