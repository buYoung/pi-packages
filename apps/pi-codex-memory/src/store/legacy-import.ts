import { MemoryUserError } from "../failure.js";
import { findRepository } from "../repositories.js";
import { canonicalCwd, digest, workspaceScope } from "../safety.js";
import type { StoreDatabase } from "./database.js";
import type { SourceExclusions } from "./exclusions.js";
import type { JobLedger } from "./jobs.js";
import { type MemoryRecord, sourceKeys } from "./memory-record.js";
import type { MemoryRecords } from "./records.js";
import type { ScopeConfig } from "./scope-config.js";

/** Copies memories a folder kept in its own scope, before repositories had scopes, into its repository's scope. */
export class LegacyImport {
    constructor(
        private readonly database: StoreDatabase,
        private readonly scopes: Pick<ScopeConfig, "getSettings" | "bumpEpoch">,
        private readonly exclusions: Pick<
            SourceExclusions,
            "exclude" | "excludedIn"
        >,
        private readonly jobs: Pick<JobLedger, "hasRunning">,
        private readonly records: MemoryRecords,
        private readonly mask: (text: string) => string,
    ) {}
    memories(cwd: string, targetScope?: string) {
        const scope = workspaceScope(cwd),
            nowMs = Date.now(),
            settings = this.scopes.getSettings(scope);
        const records = this.records
            .list(scope, nowMs)
            .filter(
                (record) =>
                    record.isPinned ||
                    nowMs - (record.lastUsedAtMs || record.generatedAtMs) <=
                        settings.maxUnusedDays * 86_400_000,
            );
        const excluded = this.exclusions.excludedIn(
            scope,
            targetScope ?? scope,
        );
        const isExcluded = (record: MemoryRecord) =>
            sourceKeys(record).some((key) => excluded.has(key));
        const affectedPaths = targetScope
            ? this.records
                  .list(targetScope, 0)
                  .filter(isExcluded)
                  .map((record) => record.path)
            : [];
        return {
            scope,
            revision: this.records.state(scope).revision,
            records: records.filter((record) => !isExcluded(record)),
            excludedSources: excluded.size,
            affectedPaths,
        };
    }
    importRecords(
        cwd: string,
        targetScope: string,
        recordIds: readonly string[],
        sourceRevision: number,
        targetRevision: number,
        nowMs = Date.now(),
    ) {
        const sourceScope = workspaceScope(cwd);
        if (
            sourceScope === targetScope ||
            findRepository(cwd)?.scope !== targetScope
        )
            throw new MemoryUserError(
                "Legacy cwd must belong to the active Git repository.",
            );
        if (new Set(recordIds).size !== recordIds.length)
            throw new MemoryUserError("Select distinct records.");
        return this.database.transaction(() => {
            this.database.ensureScope(targetScope);
            if (
                this.records.state(sourceScope).revision !== sourceRevision ||
                this.records.state(targetScope).revision !== targetRevision
            )
                throw new MemoryUserError(
                    "Memory changed during confirmation. Select the records again.",
                );
            if (this.jobs.hasRunning(sourceScope, targetScope, nowMs))
                throw new MemoryUserError(
                    "A memory job is active. Retry importing after it finishes.",
                );
            const oldSettings = this.scopes.getSettings(sourceScope),
                allSource = this.records.list(sourceScope, 0);
            const excluded = this.exclusions.excludedIn(
                sourceScope,
                targetScope,
            );
            const sourceRecordsById = new Map(
                allSource.map((record) => [record.id, record]),
            );
            const selected = recordIds.map((id) => {
                const record = sourceRecordsById.get(id);
                if (!record)
                    throw new MemoryUserError(
                        "A selected legacy record no longer exists.",
                    );
                return record;
            });
            let imported = 0,
                skipped = 0,
                removed = 0,
                exclusionsAdded = 0;
            for (const id of excluded)
                exclusionsAdded += this.exclusions.exclude(targetScope, id);
            const isExcluded = (record: MemoryRecord) =>
                sourceKeys(record).some((key) => excluded.has(key));
            for (const record of this.records.list(targetScope, 0))
                if (isExcluded(record)) {
                    this.records.remove(targetScope, record.id);
                    removed++;
                }
            const recordsById = new Map(
                this.records
                    .list(targetScope, 0)
                    .map((record) => [record.id, record]),
            );
            const recordPaths = new Set(
                [...recordsById.values()].map((record) => record.path),
            );
            for (const record of selected) {
                if (
                    isExcluded(record) ||
                    (record.expiresAtMs !== null &&
                        record.expiresAtMs <= nowMs) ||
                    (!record.isPinned &&
                        nowMs - (record.lastUsedAtMs || record.generatedAtMs) >
                            oldSettings.maxUnusedDays * 86_400_000)
                ) {
                    skipped++;
                    continue;
                }
                const duplicate = recordsById.get(record.id);
                if (duplicate) {
                    if (
                        duplicate.body !== record.body ||
                        duplicate.kind !== record.kind
                    )
                        throw new MemoryUserError(
                            `A different version of ${this.mask(record.path)} already exists in this repository; no records were imported. Deselect it or resolve the existing record first.`,
                        );
                    skipped++;
                    continue;
                }
                let path = record.path;
                if (recordPaths.has(path)) {
                    if (record.kind !== "note")
                        throw new MemoryUserError(
                            `Conflicting rollout path ${this.mask(path)}; no records were imported.`,
                        );
                    path = `extensions/ad_hoc/notes/imported-${digest(sourceScope + record.id).slice(0, 24)}.md`;
                    if (recordPaths.has(path))
                        throw new MemoryUserError(
                            `Conflicting imported note path ${path}; no records were imported.`,
                        );
                }
                const copy = {
                    ...record,
                    path,
                    body: this.mask(record.body),
                    lastUsedAtMs: nowMs,
                    usageCount: 0,
                    importedFrom: {
                        scope: sourceScope,
                        cwd: this.mask(canonicalCwd(cwd)),
                        path: record.path,
                        importedAtMs: nowMs,
                    },
                };
                this.records.put(targetScope, copy);
                recordsById.set(copy.id, copy);
                recordPaths.add(path);
                imported++;
            }
            if (imported || removed || exclusionsAdded) {
                this.records.changed(targetScope, true);
                this.scopes.bumpEpoch(targetScope, nowMs, false);
                this.records.publish(targetScope, nowMs);
            }
            return {
                imported,
                skipped,
                removed,
                excludedSources: excluded.size,
            };
        });
    }
}
