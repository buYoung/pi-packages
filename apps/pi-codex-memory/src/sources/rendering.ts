import {
    buildSessionProjection,
    type SessionEntry,
    type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { MemoryFailure } from "../failure.js";
import { jsonStringBytes, truncateMiddleBytes } from "../safety.js";
import {
    entryExposure,
    isForeignMemoryResult,
    type MemoryExposure,
    strongerExposure,
} from "./exposure.js";

export const COMPACTION_BOUNDARY = "pi-codex-memory.compaction-boundary";
const HARNESS_TOOL = /(?:pi_codex_memory|subagent|contact_supervisor)/i;
const EXTERNAL_OMISSION =
    "Assistant text omitted because it received external repository memory context; not independent evidence and not evidence of task success or failure.";
/** One rendered message; `entryIndex` is its entry's position in the projection. */
export interface RenderItem {
    entryIndex: number;
    header: string;
    content: string;
    priority: number;
    sizeBytes: number;
    isIncluded: boolean;
    isEvidence: boolean;
}
/** The JSON-escaped "\n\n" between rendered items. */
export const SEPARATOR_BYTES = 4;
export function itemBytes(items: readonly RenderItem[]): number {
    return (
        items.reduce((total, item) => total + item.sizeBytes, 0) +
        SEPARATOR_BYTES * Math.max(0, items.length - 1)
    );
}
/** The projection's messages as rendered items in order; memory exposure carries across every entry. */
export function renderItems(
    projection: SessionProjection,
    recalledEntries: ReadonlyMap<string, MemoryExposure>,
): RenderItem[] {
    const items: RenderItem[] = [];
    let exposure: MemoryExposure | undefined;
    let entryIndex = 0;
    const add = (
        header: string,
        content: string,
        priority: number,
        isEvidence: boolean,
    ) => {
        items.push({
            entryIndex,
            header,
            content,
            priority,
            sizeBytes: jsonStringBytes(header + content),
            isIncluded: true,
            isEvidence,
        });
    };
    for (const [
        index,
        { sourceEntry, messages },
    ] of projection.entries.entries()) {
        entryIndex = index;
        if (sourceEntry.type === "custom")
            exposure = strongerExposure(exposure, entryExposure(sourceEntry));
        if (
            sourceEntry.type === "custom_message" ||
            sourceEntry.type === "custom"
        )
            continue;
        for (const message of messages) {
            if (
                message.role !== "user" &&
                message.role !== "assistant" &&
                message.role !== "toolResult" &&
                message.role !== "compactionSummary" &&
                message.role !== "branchSummary"
            )
                continue;
            if (
                message.role === "user" &&
                sourceEntry.type === "message" &&
                exposure !== "external"
            )
                exposure = undefined;
            if (
                message.role === "toolResult" &&
                /^pi_codex_memory_(read|search)$/.test(message.toolName) &&
                !message.isError
            )
                exposure = strongerExposure(exposure, "local");
            if (message.role === "toolResult" && isForeignMemoryResult(message))
                exposure = "external";
            if (
                message.role === "toolResult" &&
                HARNESS_TOOL.test(message.toolName)
            )
                continue;
            const responseExposure = strongerExposure(
                exposure,
                recalledEntries.get(sourceEntry.id),
            );
            if (
                (message.role === "compactionSummary" ||
                    message.role === "branchSummary") &&
                responseExposure === "external"
            ) {
                exposure = "external";
                add(
                    `[entry=${sourceEntry.id}; harness omission notice, NOT source testimony]\n`,
                    "Generated summary omitted because its provenance may include external repository memory; not independent evidence.",
                    0,
                    false,
                );
                continue;
            }
            if (
                message.role === "assistant" &&
                responseExposure === "external"
            ) {
                // Foreign context can shape tool-use turns too. Ordinary tool requests stay as separate,
                // low-priority evidence; their arguments do not show that the call succeeded.
                const calls = message.content
                    .flatMap((part) =>
                        part.type === "toolCall" &&
                        !HARNESS_TOOL.test(part.name)
                            ? [
                                  JSON.stringify({
                                      tool: part.name,
                                      arguments: part.arguments,
                                  }),
                              ]
                            : [],
                    )
                    .join("\n");
                if (
                    message.content.some(
                        (part) => part.type === "text" && part.text.trim(),
                    )
                )
                    add(
                        `[entry=${sourceEntry.id}; harness omission notice, NOT source testimony]\n`,
                        EXTERNAL_OMISSION,
                        0,
                        false,
                    );
                if (calls)
                    add(
                        `[entry=${sourceEntry.id}; assistant; outcome=${message.stopReason}]\n`,
                        calls,
                        0,
                        true,
                    );
                continue;
            }
            // Explain the omission without recycling the response or implying task completion.
            const isRecallResponse =
                message.role === "assistant" &&
                message.stopReason === "stop" &&
                !!responseExposure;
            const isGenerated =
                message.role === "compactionSummary" ||
                message.role === "branchSummary" ||
                sourceEntry.type === "compaction" ||
                sourceEntry.type === "branch_summary";
            const isAnswer =
                message.role === "toolResult" &&
                message.toolName === "ask_user_question";
            const content = isRecallResponse
                ? "Assistant response omitted because it received memory context; not independent evidence and not evidence of task success or failure."
                : message.role === "compactionSummary" ||
                    message.role === "branchSummary"
                  ? message.summary
                  : typeof message.content === "string"
                    ? message.content
                    : message.content
                          .filter(
                              (part) =>
                                  part.type === "text" ||
                                  part.type === "toolCall",
                          )
                          .map((part) =>
                              part.type === "text"
                                  ? part.text
                                  : part.type === "toolCall" &&
                                      !HARNESS_TOOL.test(part.name)
                                    ? JSON.stringify({
                                          tool: part.name,
                                          arguments: part.arguments,
                                      })
                                    : "",
                          )
                          .join("\n");
            if (!content.trim()) continue;
            const provenance = isRecallResponse
                ? "harness omission notice, NOT source testimony"
                : isGenerated
                  ? `${message.role}: generated summary, NOT direct human testimony`
                  : message.role === "user"
                    ? "human user"
                    : isAnswer
                      ? "toolResult tool=ask_user_question; reported human answer, scoped to this task"
                      : message.role === "toolResult"
                        ? `toolResult tool=${message.toolName}`
                        : message.role;
            const status = isRecallResponse
                ? ""
                : message.role === "assistant"
                  ? `; outcome=${message.stopReason}`
                  : message.role === "toolResult"
                    ? `; isError=${message.isError}`
                    : "";
            const header = `[entry=${sourceEntry.id}; ${provenance}${status}]\n`;
            const priority = isRecallResponse
                ? 0
                : (message.role === "user" && !isGenerated) || isAnswer
                  ? 3
                  : isGenerated ||
                      (message.role === "assistant" &&
                          message.stopReason === "stop")
                    ? 2
                    : message.role === "toolResult" &&
                        Buffer.byteLength(content) <= 1024
                      ? 1
                      : 0;
            add(header, content, priority, !isRecallResponse);
        }
    }
    return items;
}
export function renderProjection(
    projection: SessionProjection,
    maxBytes: number,
    recalledEntries: ReadonlyMap<string, MemoryExposure> = new Map(),
): string {
    return fitItems(renderItems(projection, recalledEntries), maxBytes);
}
/** Joins items within maxBytes, shortening and then omitting the least important first. */
export function fitItems(
    source: readonly RenderItem[],
    maxBytes: number,
): string {
    // Fitting rewrites items, so each part is fitted on its own copies.
    const items = source.map((item) => ({ ...item }));
    if (!items.some((item) => item.isEvidence)) return "";
    let totalBytes = itemBytes(items);
    const render = () =>
        items
            .filter((item) => item.isIncluded)
            .map((item) => item.header + item.content)
            .join("\n\n");
    if (totalBytes <= maxBytes) return render();
    const marker =
        "[History budget: tool/assistant evidence was shortened or omitted. Missing evidence is unknown; never infer refusal or permission.]\n\n";
    const availableBytes = maxBytes - jsonStringBytes(marker);
    if (availableBytes < 0) throw new MemoryFailure("input_budget");
    let count = items.length;
    const shorten = (index: number, limitBytes: number) => {
        const item = items[index]!;
        const content = truncateMiddleBytes(item.content, limitBytes);
        const sizeBytes = jsonStringBytes(item.header + content);
        totalBytes += sizeBytes - item.sizeBytes;
        item.content = content;
        item.sizeBytes = sizeBytes;
    };
    const omit = (index: number) => {
        const item = items[index]!;
        totalBytes -= item.sizeBytes + (count > 1 ? 4 : 0);
        item.isIncluded = false;
        count--;
    };
    // Prefer retaining both chronological endpoints within each lower-priority class.
    const middleFirst = items
        .map((_, index) => index)
        .sort(
            (a, b) =>
                Math.abs(a - (items.length - 1) / 2) -
                Math.abs(b - (items.length - 1) / 2),
        );
    for (const priority of [0, 1]) {
        for (const index of middleFirst) {
            if (totalBytes <= availableBytes) break;
            if (items[index]!.priority === priority) shorten(index, 2048);
        }
        for (const index of middleFirst) {
            if (totalBytes <= availableBytes) break;
            if (items[index]!.priority === priority) omit(index);
        }
    }
    for (const index of middleFirst) {
        if (totalBytes <= availableBytes) break;
        if (items[index]!.priority === 2) shorten(index, 2048);
    }
    for (const index of middleFirst) {
        if (totalBytes <= availableBytes) break;
        if (items[index]!.priority === 2) omit(index);
    }
    // Do not silently erase human decisions when even the protected inputs exceed the budget.
    if (totalBytes > availableBytes) throw new MemoryFailure("input_budget");
    return marker + render();
}
export function extractionProjection(
    branch: readonly SessionEntry[],
): SessionProjection {
    const editedIds = new Set(
        branch
            .filter((entry) => entry.type === "context_edit")
            .map((entry) => entry.targetId),
    );
    // This is a request-local view, not a rewritten session graph. Keep every id/parent
    // link and let the public SDK apply branch-local context edits. An edited
    // compaction remains a barrier, including in imported/hand-edited session files.
    const entries = branch.map(
        (entry): SessionEntry =>
            entry.type === "compaction" && !editedIds.has(entry.id)
                ? {
                      type: "custom",
                      id: entry.id,
                      parentId: entry.parentId,
                      timestamp: entry.timestamp,
                      customType: COMPACTION_BOUNDARY,
                  }
                : entry,
    );
    return buildSessionProjection(entries, branch.at(-1)?.id ?? null);
}
