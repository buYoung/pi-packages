import { randomUUID } from "node:crypto";
import type { MemorySettings } from "../config.js";
import { MemoryUserError } from "../failure.js";
import { SUMMARY_MAX_BYTES } from "../safety.js";
import type { ArtifactPublisher } from "./artifacts.js";
import type { StoreDatabase } from "./database.js";
import type { SourceExclusions } from "./exclusions.js";
import { isUnused, type MemoryRecord, sourceKeys } from "./memory-record.js";
import type { ScopeConfig } from "./scope-config.js";

export interface ScopeState {
    revision: number;
    generation: number;
    summary: string;
    consolidatedAtMs: number;
    inputs: Record<string, string>;
}

/** Each scope's memory records and summary state, and the user's notes, edits and retention. */
export class MemoryRecords {
    constructor(
        private readonly database: StoreDatabase,
        private readonly scopes: Pick<ScopeConfig, "bumpEpoch">,
        private readonly exclusions: Pick<SourceExclusions, "exclude">,
        private readonly artifacts: Pick<ArtifactPublisher, "publish">,
        private readonly mask: (text: string) => string,
    ) {}
    state(scope: string): ScopeState {
        const row = this.database
            .prepare("SELECT * FROM scopes WHERE scope = ?")
            .get(scope) as
            | {
                  revision: number;
                  generation: number;
                  summary: string;
                  consolidated_at: number;
                  inputs: string;
              }
            | undefined;
        return row
            ? {
                  revision: row.revision,
                  generation: row.generation,
                  summary: row.summary,
                  consolidatedAtMs: row.consolidated_at,
                  inputs: JSON.parse(row.inputs),
              }
            : {
                  revision: 0,
                  generation: 0,
                  summary: "",
                  consolidatedAtMs: 0,
                  inputs: {},
              };
    }
    list(scope: string, nowMs = Date.now()): MemoryRecord[] {
        const rows = this.database
            .prepare("SELECT value FROM records WHERE scope = ? ORDER BY path")
            .all(scope) as { value: string }[];
        return rows
            .map((row) => JSON.parse(row.value) as MemoryRecord)
            .filter(
                (record) =>
                    record.expiresAtMs === null || record.expiresAtMs > nowMs,
            );
    }
    // Raw writes for the store's job completion and legacy import, inside their transactions.
    // They neither mask nor validate.
    put(scope: string, record: MemoryRecord): void {
        this.database
            .prepare(
                "INSERT OR REPLACE INTO records(scope,id,path,value) VALUES (?,?,?,?)",
            )
            .run(scope, record.id, record.path, JSON.stringify(record));
    }
    remove(scope: string, id: string): void {
        this.database
            .prepare("DELETE FROM records WHERE scope = ? AND id = ?")
            .run(scope, id);
    }
    changed(scope: string, invalidate: boolean): void {
        this.database
            .prepare(
                `UPDATE scopes SET revision = revision + 1${invalidate ? ", summary = '', generation = generation + 1" : ""} WHERE scope = ?`,
            )
            .run(scope);
    }
    /** Makes an injected summary snapshot stale without changing the records' revision. */
    bumpGeneration(scope: string): void {
        this.database
            .prepare(
                "UPDATE scopes SET generation = generation + 1 WHERE scope = ?",
            )
            .run(scope);
    }
    setSummary(
        scope: string,
        summary: string,
        inputs: Record<string, string>,
        consolidatedAtMs: number,
    ): void {
        this.database
            .prepare(
                "UPDATE scopes SET summary = ?, inputs = ?, consolidated_at = ? WHERE scope = ?",
            )
            .run(summary, JSON.stringify(inputs), consolidatedAtMs, scope);
    }
    /** Writes the scope's Markdown copy from the current records and summary. */
    publish(scope: string, nowMs: number): void {
        this.artifacts.publish(
            scope,
            this.list(scope, nowMs),
            this.state(scope).summary,
        );
    }
    addNote(
        scope: string,
        note: string,
        nowMs = Date.now(),
        filename?: string,
    ): MemoryRecord {
        const body = this.mask(note).trim();
        if (!body || Buffer.byteLength(body) > SUMMARY_MAX_BYTES)
            throw new Error("Note must contain 1–9000 UTF-8 bytes.");
        if (filename && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}\.md$/.test(filename))
            throw new Error("Invalid note filename.");
        return this.database.transaction(() => {
            this.database.ensureScope(scope);
            const id = randomUUID();
            const record: MemoryRecord = {
                id,
                path: `extensions/ad_hoc/notes/${filename ?? `${id}.md`}`,
                kind: "note",
                body,
                source: null,
                generatedAtMs: nowMs,
                lastUsedAtMs: 0,
                usageCount: 0,
                isPinned: true,
                expiresAtMs: null,
            };
            if (
                this.list(scope, nowMs).some(
                    (item) => item.path === record.path,
                )
            )
                throw new Error("Note already exists.");
            this.put(scope, record);
            this.changed(scope, true);
            this.publish(scope, nowMs);
            return record;
        });
    }
    /** Replaces a memory with an edited note, or forgets it with null; returns the note's path. */
    revise(
        scope: string,
        path: string,
        body: string | null,
        nowMs = Date.now(),
    ): string | undefined {
        return this.database.transaction(() => {
            this.database.ensureScope(scope);
            const record = this.list(scope, nowMs).find(
                (item) => item.path === path,
            );
            if (!record) throw new MemoryUserError("Memory record not found.");
            for (const key of sourceKeys(record))
                this.exclusions.exclude(scope, key);
            this.remove(scope, record.id);
            let notePath: string | undefined;
            if (body !== null) {
                const masked = this.mask(body).trim();
                if (!masked || Buffer.byteLength(masked) > SUMMARY_MAX_BYTES)
                    throw new MemoryUserError(
                        "Correction must contain 1–9000 UTF-8 bytes.",
                    );
                const id = randomUUID();
                notePath = `extensions/ad_hoc/notes/${id}.md`;
                this.put(scope, {
                    ...record,
                    id,
                    source: null,
                    importedFrom: undefined,
                    kind: "note",
                    path: notePath,
                    body: masked,
                    isPinned: true,
                    generatedAtMs: nowMs,
                });
            }
            this.bumpGeneration(scope);
            this.scopes.bumpEpoch(scope, nowMs, false);
            this.changed(scope, true);
            this.publish(scope, nowMs);
            return notePath;
        });
    }
    setRetention(
        scope: string,
        path: string,
        isPinned: boolean,
        expiresAtMs: number | null,
    ): void {
        if (
            expiresAtMs !== null &&
            (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now())
        )
            throw new Error("Expiry must be a future timestamp.");
        this.database.transaction(() => {
            const record = this.list(scope).find((item) => item.path === path);
            if (!record) throw new MemoryUserError("Memory record not found.");
            this.put(scope, { ...record, isPinned, expiresAtMs });
            this.changed(scope, false);
        });
    }
    /**
     * Deletes a memory and leaves a tombstone so its source is not turned into memory again: the
     * whole conversation for a memory made before sessions had parts, otherwise only its part.
     */
    private deleteRecord(scope: string, record: MemoryRecord): void {
        this.remove(scope, record.id);
        this.exclusions.exclude(scope, record.source?.id ?? record.id);
    }
    /**
     * Deletes unused memories that a summary built from `inputs` does not draw on. One it draws on
     * stays until consolidation leaves it out, so the summary never points at a deleted source.
     */
    retireUnused(
        scope: string,
        settings: Pick<MemorySettings, "maxUnusedDays">,
        nowMs: number,
        inputs: Record<string, string>,
    ): boolean {
        let isRetired = false;
        for (const record of this.list(scope, nowMs)) {
            if (!isUnused(record, settings, nowMs) || record.path in inputs)
                continue;
            this.deleteRecord(scope, record);
            isRetired = true;
        }
        return isRetired;
    }
    /**
     * Retention cleanup. A memory past the expiry the user set is deleted now and clears the
     * summary; an unused memory leaves the summary at the next consolidation, then storage.
     */
    prune(scope: string, settings: MemorySettings, nowMs: number): void {
        this.database.transaction(() => {
            this.database.ensureScope(scope);
            const rows = this.database
                .prepare("SELECT value FROM records WHERE scope = ?")
                .all(scope) as { value: string }[];
            let isExpired = false;
            for (const row of rows) {
                const record = JSON.parse(row.value) as MemoryRecord;
                if (record.expiresAtMs === null || record.expiresAtMs > nowMs)
                    continue;
                this.deleteRecord(scope, record);
                isExpired = true;
            }
            const isRetired = this.retireUnused(
                scope,
                settings,
                nowMs,
                this.state(scope).inputs,
            );
            if (!isExpired && !isRetired) return;
            this.changed(scope, isExpired);
            this.bumpGeneration(scope);
            this.publish(scope, nowMs);
        });
    }
    reset(scope: string, nowMs = Date.now()): void {
        this.database.transaction(() => {
            this.database.ensureScope(scope);
            for (const record of this.list(scope, 0))
                for (const key of sourceKeys(record))
                    this.exclusions.exclude(scope, key);
            this.database
                .prepare("DELETE FROM records WHERE scope = ?")
                .run(scope);
            this.database
                .prepare(
                    "UPDATE scopes SET generation = generation + 1, revision = revision + 1, summary = '' WHERE scope = ?",
                )
                .run(scope);
            this.scopes.bumpEpoch(scope, nowMs, false);
            this.publish(scope, nowMs);
        });
    }
    markUsed(
        scope: string,
        paths: readonly string[],
        nowMs = Date.now(),
    ): void {
        this.database.transaction(() => {
            for (const record of this.list(scope, nowMs))
                if (paths.includes(record.path))
                    this.put(scope, {
                        ...record,
                        usageCount: record.usageCount + 1,
                        lastUsedAtMs: nowMs,
                    });
        });
    }
}
