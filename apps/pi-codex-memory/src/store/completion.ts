import type { MemorySettings } from "../config.js";
import { digest, SUMMARY_MAX_BYTES, truncateMiddleBytes } from "../safety.js";
import type { StoreDatabase } from "./database.js";
import type { SourceExclusions } from "./exclusions.js";
import type { JobLease, JobLedger } from "./jobs.js";
import {
    type RolloutSource,
    recordSessionId,
    sourceSessionId,
} from "./memory-record.js";
import type { MemoryRecords } from "./records.js";

/** Publishes what an extraction or consolidation job made, only while its lease owns the job. */
export class JobCompletion {
    constructor(
        private readonly database: StoreDatabase,
        private readonly jobs: Pick<
            JobLedger,
            "owns" | "succeed" | "forget" | "clearScanned"
        >,
        private readonly exclusions: Pick<SourceExclusions, "isSourceExcluded">,
        private readonly records: MemoryRecords,
        private readonly mask: (text: string) => string,
    ) {}
    completeExtraction(
        lease: JobLease,
        source: RolloutSource,
        summary: string,
        slug: string,
        nowMs: number,
        wasNormalized = false,
    ): boolean {
        return this.database.transaction(() => {
            if (
                !this.jobs.owns(lease, nowMs) ||
                this.exclusions.isSourceExcluded(lease.scope, source)
            )
                return false;
            const prior = this.records
                .list(lease.scope, nowMs)
                .find((record) => record.id === source.id);
            const masked = this.mask(summary).trim();
            const marker =
                "\n[Middle omitted at memory storage limit; missing evidence is unknown.]\n";
            const body = truncateMiddleBytes(masked, SUMMARY_MAX_BYTES, marker);
            const truncatedBytes =
                body === masked
                    ? 0
                    : Buffer.byteLength(masked) -
                      Buffer.byteLength(body) +
                      Buffer.byteLength(marker);
            if (body) {
                const {
                    text: _text,
                    partIds: _partIds,
                    fileSizeBytes: _fileSizeBytes,
                    fileModifiedAtMs: _fileModifiedAtMs,
                    ...provenance
                } = source;
                const safeSlug =
                    this.mask(slug)
                        .toLowerCase()
                        .replace(/[^a-z0-9-]+/g, "-")
                        .replace(/^-|-$/g, "")
                        .slice(0, 60) || "session";
                this.records.put(lease.scope, {
                    id: source.id,
                    path: `rollout_summaries/${digest(source.id).slice(0, 16)}-${safeSlug}.md`,
                    kind: "rollout",
                    body,
                    truncatedBytes,
                    wasNormalized,
                    source: {
                        ...provenance,
                        cwd: this.mask(provenance.cwd),
                        file: this.mask(provenance.file),
                        ...(provenance.repository
                            ? {
                                  repository: {
                                      ...provenance.repository,
                                      commonDirectory: this.mask(
                                          provenance.repository.commonDirectory,
                                      ),
                                      worktreeRoot: this.mask(
                                          provenance.repository.worktreeRoot,
                                      ),
                                      branchAtCapture:
                                          provenance.repository
                                              .branchAtCapture === null
                                              ? null
                                              : this.mask(
                                                    provenance.repository
                                                        .branchAtCapture,
                                                ),
                                  },
                              }
                            : {}),
                    },
                    generatedAtMs: nowMs,
                    lastUsedAtMs: prior?.lastUsedAtMs ?? 0,
                    usageCount: prior?.usageCount ?? 0,
                    isPinned: prior?.isPinned ?? false,
                    expiresAtMs: prior?.expiresAtMs ?? null,
                });
            } else this.records.remove(lease.scope, source.id);
            const isRetired = this.retireOtherParts(lease.scope, source);
            if (body || prior || isRetired)
                this.records.changed(lease.scope, !!prior || isRetired);
            this.jobs.succeed(lease, nowMs);
            this.records.publish(lease.scope, nowMs);
            return true;
        });
    }
    /**
     * Deletes the session's memories of parts its current branch no longer has: a latest part that
     * has since closed, or parts of a branch the session left. They leave no tombstone. A deleted
     * part's job row goes too, so another session that still holds it makes it again; a closed part
     * may be such a shared one, so its deletion also clears the scanned-file marks.
     */
    private retireOtherParts(scope: string, source: RolloutSource): boolean {
        if (!source.partIds) return false;
        let isRetired = false,
            isShared = false;
        for (const record of this.records.list(scope, 0)) {
            if (
                record.kind !== "rollout" ||
                record.id === source.id ||
                recordSessionId(record) !== sourceSessionId(source) ||
                source.partIds.includes(record.id)
            )
                continue;
            this.records.remove(scope, record.id);
            this.jobs.forget(scope, `extract:${record.id}`);
            isRetired = true;
            if (record.source?.part && !record.source.part.isLatest)
                isShared = true;
        }
        if (isShared) this.jobs.clearScanned(scope);
        return isRetired;
    }
    /**
     * Publishes a summary built from `inputs`. With `retention`, unused memories it no longer
     * draws on are deleted with it.
     */
    completeConsolidation(
        lease: JobLease,
        revision: number,
        inputs: Record<string, string>,
        summary: string,
        nowMs: number,
        retention?: Pick<MemorySettings, "maxUnusedDays">,
    ): boolean {
        return this.database.transaction(() => {
            if (
                !this.jobs.owns(lease, nowMs) ||
                this.records.state(lease.scope).revision !== revision
            )
                return false;
            this.records.setSummary(
                lease.scope,
                this.mask(summary),
                inputs,
                // Only a summary the model wrote starts the interval; an empty template does not.
                Object.keys(inputs).length ? nowMs : 0,
            );
            if (
                retention &&
                this.records.retireUnused(lease.scope, retention, nowMs, inputs)
            ) {
                this.records.changed(lease.scope, false);
                this.records.bumpGeneration(lease.scope);
            }
            this.jobs.succeed(lease, nowMs);
            this.records.publish(lease.scope, nowMs);
            return true;
        });
    }
}
