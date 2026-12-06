import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type {
    ExtensionContext,
    SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { repositoryPath } from "../repositories.js";

/** Version 2 records `exposure`; version-1 markers prove only that some memory context was received. */
export const RECALL_ENTRY = "pi-codex-memory.recall";
export type MemoryExposure = "local" | "external";
export function strongerExposure(
    current: MemoryExposure | undefined,
    next: MemoryExposure | undefined,
): MemoryExposure | undefined {
    return current === "external" || next === "external"
        ? "external"
        : (current ?? next);
}
/** Identifies the delivered foreign result structure, never a substring inside local memory content. */
export function isForeignMemoryResult(message: ToolResultMessage): boolean {
    const tool = /^pi_codex_memory_(list|read|search)$/.exec(
        message.toolName,
    )?.[1];
    if (!tool || message.isError) return false;
    let value: unknown = message.details;
    if (value === undefined) {
        try {
            value = JSON.parse(
                message.content
                    .map((part) => (part.type === "text" ? part.text : ""))
                    .join(""),
            );
        } catch {
            return false;
        }
    }
    const result = (value && typeof value === "object" ? value : {}) as Record<
        string,
        unknown
    > & { repository?: { id?: unknown } };
    if (tool === "list" && Array.isArray(result.repositories))
        return (
            typeof result.current_scope === "string" &&
            typeof result.truncated === "boolean" &&
            (result.repositories as ({ id?: unknown } | null)[]).some(
                (item) =>
                    typeof item?.id === "string" &&
                    item.id !== result.current_scope,
            )
        );
    const hasPayload =
        tool === "read"
            ? typeof result.content === "string"
            : Array.isArray(
                  tool === "search" ? result.matches : result.entries,
              );
    if (
        !hasPayload ||
        typeof result.path !== "string" ||
        !result.path.startsWith("repositories/")
    )
        return false;
    try {
        return repositoryPath(result.path)?.scope === result.repository?.id;
    } catch {
        return false;
    }
}
export function entryExposure(entry: SessionEntry): MemoryExposure | undefined {
    if (entry.type === "custom" && entry.customType === RECALL_ENTRY)
        return (entry.data as { exposure?: unknown } | undefined)?.exposure ===
            "external"
            ? "external"
            : "local";
    return entry.type === "message" &&
        entry.message.role === "toolResult" &&
        isForeignMemoryResult(entry.message)
        ? "external"
        : undefined;
}
export type SessionEntryLookup = ExtensionContext["sessionManager"]["getEntry"];
/** Inspect provenance only; never add abandoned-branch messages to extraction input. */
export function externalSummaryIds(
    branch: readonly SessionEntry[],
    getEntry?: SessionEntryLookup,
): Set<string> {
    const byId = new Map(branch.map((entry) => [entry.id, entry]));
    const lookup = getEntry ?? ((id: string) => byId.get(id));
    const summaries = new Set<string>(),
        safe = new Set<string>();
    for (const summary of branch) {
        if (summary.type !== "branch_summary") continue;
        const pending = [{ id: summary.fromId, isExit: false }],
            visiting = new Set<string>();
        while (pending.length) {
            const frame = pending.pop()!;
            if (frame.isExit) {
                visiting.delete(frame.id);
                safe.add(frame.id);
                continue;
            }
            if (safe.has(frame.id)) continue;
            const entry = lookup(frame.id);
            // Forked/exported histories may omit summary ancestors. Unknown/cyclic
            // provenance is not sufficient to treat a generated summary as local.
            if (
                !entry ||
                visiting.has(frame.id) ||
                entryExposure(entry) === "external"
            ) {
                summaries.add(summary.id);
                break;
            }
            visiting.add(frame.id);
            pending.push({ id: frame.id, isExit: true });
            if (entry.parentId !== null)
                pending.push({ id: entry.parentId, isExit: false });
            if (entry.type === "branch_summary")
                pending.push({ id: entry.fromId, isExit: false });
        }
    }
    return summaries;
}
/** Earlier exposure includes the provenance of summaries carried over from abandoned branches. */
export function branchExposure(
    branch: readonly SessionEntry[],
    getEntry?: SessionEntryLookup,
): MemoryExposure | undefined {
    if (externalSummaryIds(branch, getEntry).size) return "external";
    let exposure: MemoryExposure | undefined;
    for (const entry of branch)
        exposure = strongerExposure(exposure, entryExposure(entry));
    return exposure;
}
