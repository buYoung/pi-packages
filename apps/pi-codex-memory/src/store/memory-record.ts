import type { MemorySettings } from "../config.js";
import type { RepositoryObservation } from "../repositories.js";

/** One part of a session to turn into memory: the whole session unless it is too long for one input. */
export interface RolloutSource {
    /** The part's ID; the session ID when the session is one part. */
    id: string;
    /** Absent from a source built before sessions had parts, whose id is the session ID. */
    sessionId?: string;
    cwd: string;
    file: string;
    leafId: string | null;
    updatedAtMs: number;
    fingerprint: string;
    text: string;
    /** Present when the session has several parts; numbered from 1 in conversation order. */
    part?: { number: number; isLatest: boolean };
    /** Every part ID of the session's current branch, including parts this read left out. */
    partIds?: readonly string[];
    /** The session file's size and mtime when it was read. */
    fileSizeBytes?: number;
    fileModifiedAtMs?: number;
    repository?: RepositoryObservation;
}
/** A memory's provenance. Memories made before sessions had parts carry no sessionId; their id is the session ID. */
export type RecordSource = Omit<
    RolloutSource,
    "text" | "partIds" | "fileSizeBytes" | "fileModifiedAtMs"
>;
/** The session a source came from. */
export function sourceSessionId(
    source: Pick<RolloutSource, "id" | "sessionId">,
): string {
    return source.sessionId ?? source.id;
}
/** The session a memory came from. */
export function recordSessionId(record: MemoryRecord): string | undefined {
    return record.source ? sourceSessionId(record.source) : undefined;
}
/** Tombstone keys that exclude a memory's source: its session and its own part. */
export function sourceKeys(record: MemoryRecord): string[] {
    return [
        ...new Set([
            recordSessionId(record) ?? record.id,
            record.source?.id ?? record.id,
        ]),
    ];
}
export interface MemoryRecord {
    id: string;
    path: string;
    kind: "rollout" | "note";
    body: string;
    source: RecordSource | null;
    generatedAtMs: number;
    lastUsedAtMs: number;
    usageCount: number;
    truncatedBytes?: number;
    wasNormalized?: boolean;
    isPinned: boolean;
    expiresAtMs: number | null;
    importedFrom?: {
        scope: string;
        cwd: string;
        path: string;
        importedAtMs: number;
    };
}
/**
 * Whether a memory went unused for the retention period, counted from its last use or creation.
 * Pinned memories never do.
 */
export function isUnused(
    record: MemoryRecord,
    settings: Pick<MemorySettings, "maxUnusedDays">,
    nowMs: number,
): boolean {
    return (
        !record.isPinned &&
        nowMs - (record.lastUsedAtMs || record.generatedAtMs) >
            settings.maxUnusedDays * 86_400_000
    );
}
