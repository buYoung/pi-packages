import type { MemorySettings } from "../config.js";
import { MemoryFailure } from "../failure.js";
import { consolidationPrompt } from "../prompts.js";
import { CONSOLIDATED_MAX_BYTES, digest } from "../safety.js";
import { isUnused, type MemoryRecord } from "../store/memory-record.js";
import type { MemoryStore } from "../store/memory-store.js";

export const EMPTY_SUMMARY =
    "v1\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n";
function parseObject(text: string, keys: string[]): Record<string, string> {
    if (Buffer.byteLength(text) > 128 * 1024)
        throw new MemoryFailure("output_length");
    const trimmed = text.trim();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    let value: unknown;
    try {
        value = JSON.parse(fenced ? fenced[1]! : trimmed);
    } catch {
        throw new MemoryFailure("schema_invalid");
    }
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).length !== keys.length ||
        Object.keys(value).some((key) => !keys.includes(key)) ||
        keys.some(
            (key) =>
                typeof (value as Record<string, unknown>)[key] !== "string",
        )
    )
        throw new MemoryFailure("schema_invalid");
    return value as Record<string, string>;
}
export function parseExtraction(text: string): {
    rollout_summary: string;
    rollout_slug: string;
} {
    return parseObject(text, ["rollout_summary", "rollout_slug"]) as {
        rollout_summary: string;
        rollout_slug: string;
    };
}
export function parseConsolidation(
    text: string,
    paths: ReadonlySet<string>,
    sourceIds?: ReadonlyMap<string, string | null>,
): string {
    const summary = parseObject(text, ["memory_summary"]).memory_summary!;
    if (Buffer.byteLength(summary) >= CONSOLIDATED_MAX_BYTES)
        throw new MemoryFailure("output_length");
    if (!/^v1\r?\n/.test(summary)) throw new MemoryFailure("schema_invalid");
    for (const heading of [
        "User Profile",
        "User preferences",
        "General Tips",
        "What's in Memory",
    ])
        if (!summary.split(/\r?\n/).includes(`## ${heading}`))
            throw new MemoryFailure("schema_invalid");
    for (const line of summary.split(/\r?\n/)) {
        const pointers = [
            ...line.matchAll(
                /(?:rollout_summaries|extensions\/ad_hoc\/notes)\/[A-Za-z0-9_-]+\.md/g,
            ),
        ].map((match) => match[0]);
        if (pointers.some((path) => !paths.has(path)))
            throw new MemoryFailure("ungrounded_pointer");
        if (!sourceIds) continue;
        for (const match of line.matchAll(
            /\bthread_id\s*[:=]\s*([A-Za-z0-9_-]+)/g,
        )) {
            const id = match[1]!;
            const allowed = pointers.length
                ? pointers.map((path) => sourceIds.get(path))
                : [...sourceIds.values()];
            if (
                !allowed.some(
                    (value) =>
                        value === id ||
                        (value === null &&
                            id === "null" &&
                            pointers.length > 0),
                )
            )
                throw new MemoryFailure("ungrounded_pointer");
        }
    }
    return summary;
}
/** When a memory's conversation took place: its last message, or when a note was written. */
function conversationTime(record: MemoryRecord): number {
    return record.source?.updatedAtMs ?? record.generatedAtMs;
}
/**
 * The next summary request. The summary reflects every current memory: when they do not all fit,
 * only added and changed ones go, newest conversation first, and what does not fit waits for the
 * next request, which builds on the summary this one produces.
 */
export function consolidationInput(
    store: MemoryStore,
    scope: string,
    settings: MemorySettings,
    nowMs: number,
): {
    text: string;
    /** The digest of every memory the summary reflects once this request succeeds. */
    inputs: Record<string, string>;
    revision: number;
    /** The memories supplied in full. */
    records: MemoryRecord[];
    /** Every memory the summary reflects once this request succeeds. */
    reflected: MemoryRecord[];
    /** Added or changed memories left for a later request. */
    remaining: number;
} {
    const state = store.records.state(scope);
    // An unused memory goes to `removed`, so the summary drops what only it supported.
    const current = store.records
        .list(scope, nowMs)
        .filter((record) => !isUnused(record, settings, nowMs))
        .sort(
            (a, b) =>
                Number(b.isPinned) - Number(a.isPinned) ||
                b.usageCount - a.usageCount ||
                (b.lastUsedAtMs || b.generatedAtMs) -
                    (a.lastUsedAtMs || a.generatedAtMs) ||
                a.path.localeCompare(b.path),
        )
        .slice(0, settings.maxSources);
    const digests = new Map(
        current.map((record) => [
            record.path,
            digest(store.artifacts.document(record)),
        ]),
    );
    // A cleared summary reflects nothing, whatever it was built from.
    const before: Record<string, string> = state.summary ? state.inputs : {};
    const isPending = (record: MemoryRecord) =>
        before[record.path] !== digests.get(record.path);
    const document = (record: MemoryRecord) => ({
        path: record.path,
        thread_id: record.source?.sessionId ?? record.source?.id ?? null,
        content: store.artifacts.document(record),
    });
    const size = (record: MemoryRecord) =>
        Buffer.byteLength(JSON.stringify(document(record))) + 2;
    // The manifest names each current memory at most once.
    const budget =
        settings.maxInputBytes -
        Buffer.byteLength(consolidationPrompt) -
        Buffer.byteLength(state.summary) -
        32 * 1024 -
        Buffer.byteLength(JSON.stringify(current.map((record) => record.path)));
    const pending = current.filter(isPending);
    // When every memory fits, all go as evidence for what the summary keeps. Otherwise only
    // waiting ones go, newest conversation first, and the summary stands for the rest.
    const records: MemoryRecord[] = [];
    if (current.reduce((bytes, record) => bytes + size(record), 0) <= budget)
        records.push(...current);
    else {
        let bytes = 0;
        for (const record of [...pending].sort(
            (a, b) =>
                Number(b.isPinned) - Number(a.isPinned) ||
                conversationTime(b) - conversationTime(a) ||
                a.path.localeCompare(b.path),
        )) {
            if (bytes + size(record) > budget) continue;
            records.push(record);
            bytes += size(record);
        }
        // Every request takes at least one waiting memory, so the summary reaches them all.
        if (pending.length && !records.length)
            throw new MemoryFailure("input_budget");
    }
    const isSupplied = new Set(records.map((record) => record.path));
    const byPath = (a: MemoryRecord, b: MemoryRecord) =>
        a.path.localeCompare(b.path);
    records.sort(byPath);
    // A changed memory not supplied stays reflected as it was.
    const reflected = current
        .filter(
            (record) => isSupplied.has(record.path) || record.path in before,
        )
        .sort(byPath);
    const inputs = Object.fromEntries(
        reflected.map((record) => [
            record.path,
            isSupplied.has(record.path)
                ? digests.get(record.path)!
                : before[record.path]!,
        ]),
    );
    const changes = {
        added: records
            .filter((record) => !(record.path in before))
            .map((record) => record.path),
        changed: records
            .filter((record) => record.path in before && isPending(record))
            .map((record) => record.path),
        removed: Object.keys(before).filter((path) => !digests.has(path)),
        retained: reflected
            .filter((record) => !isSupplied.has(record.path))
            .map((record) => record.path),
    };
    const text = JSON.stringify({
        memory_version: 2,
        changes,
        previous_memory_summary: state.summary,
        previous_memory_summary_bytes: Buffer.byteLength(state.summary),
        documents: records.map(document),
    });
    if (
        Buffer.byteLength(text) + Buffer.byteLength(consolidationPrompt) >
        settings.maxInputBytes
    )
        throw new MemoryFailure("input_budget");
    return {
        text,
        inputs,
        revision: state.revision,
        records,
        reflected,
        remaining: pending.filter((record) => !isSupplied.has(record.path))
            .length,
    };
}
