import { randomUUID } from "node:crypto";
import type { MemorySettings } from "../config.js";
import {
    MemoryFailure,
    type MemoryFailureCode,
    type MemoryUsage,
} from "../failure.js";
import type { StoreDatabase } from "./database.js";
import type { SourceExclusions } from "./exclusions.js";
import type { RolloutSource } from "./memory-record.js";
import type { ScopeConfig } from "./scope-config.js";

export interface JobLease {
    scope: string;
    key: string;
    owner: string;
    /** The scope's lease epoch at claim time; a later epoch voids the lease. */
    epoch: number;
    fingerprint: string;
}
interface JobRow {
    owner: string | null;
    lease_until: number;
    retry_at: number;
    attempts: number;
    status: string;
    fingerprint: string;
}

function canClaim(
    row: JobRow | undefined,
    fingerprint: string,
    nowMs: number,
    settings: MemorySettings,
    force: boolean,
): boolean {
    if (row?.owner && row.lease_until > nowMs) return false;
    if (row?.fingerprint !== fingerprint) return true;
    if (row.status === "succeeded") return false;
    return (
        force || (row.retry_at <= nowMs && row.attempts < settings.maxAttempts)
    );
}
/**
 * Memory jobs in every Pi process: claims, leases, retries and failures, the model calls they
 * count, and the session files scheduled scans found no work in.
 */
export class JobLedger {
    constructor(
        private readonly database: StoreDatabase,
        private readonly scopes: Pick<ScopeConfig, "epoch" | "getSettings">,
        private readonly exclusions: Pick<
            SourceExclusions,
            "isForgotten" | "isSourceExcluded"
        >,
    ) {}
    claim(
        scope: string,
        key: string,
        fingerprint: string,
        nowMs: number,
        settings: MemorySettings,
        force = false,
    ): JobLease | null {
        return this.database.transaction(() => {
            this.database.ensureScope(scope);
            const row = this.job(scope, key);
            if (!canClaim(row, fingerprint, nowMs, settings, force))
                return null;
            const isSame = row?.fingerprint === fingerprint;
            const owner = randomUUID();
            this.database
                .prepare(`INSERT OR REPLACE INTO jobs(scope,key,fingerprint,owner,lease_until,retry_at,attempts,status)
                VALUES (?,?,?,?,?,0,?,'running')`)
                .run(
                    scope,
                    key,
                    fingerprint,
                    owner,
                    nowMs + settings.timeoutMs + 10_000,
                    isSame && !force ? (row?.attempts ?? 0) + 1 : 1,
                );
            return {
                scope,
                key,
                owner,
                fingerprint,
                epoch: this.scopes.epoch(scope),
            };
        });
    }
    private job(scope: string, key: string): JobRow | undefined {
        return this.database
            .prepare("SELECT * FROM jobs WHERE scope = ? AND key = ?")
            .get(scope, key) as unknown as JobRow | undefined;
    }
    /** Whether claim() would take the job now, so a coordinator skips waiting jobs before validating a model. */
    isClaimable(
        scope: string,
        key: string,
        fingerprint: string,
        nowMs: number,
        settings: MemorySettings,
        force = false,
    ): boolean {
        return canClaim(
            this.job(scope, key),
            fingerprint,
            nowMs,
            settings,
            force,
        );
    }
    /** When the job last succeeded; a session file not modified since then needs no reading. */
    succeededAt(scope: string, key: string): number | undefined {
        const row = this.database
            .prepare(
                "SELECT finished_at FROM jobs WHERE scope = ? AND key = ? AND status = 'succeeded'",
            )
            .get(scope, key) as { finished_at: number } | undefined;
        return row?.finished_at;
    }
    /** Jobs running now in a scope, in any Pi process. */
    runningJobs(
        scope: string,
        nowMs: number,
    ): { extractions: number; isConsolidating: boolean } {
        const keys = (
            this.database
                .prepare(
                    "SELECT key FROM jobs WHERE scope = ? AND owner IS NOT NULL AND lease_until > ?",
                )
                .all(scope, nowMs) as { key: string }[]
        ).map((row) => row.key);
        return {
            extractions: keys.filter((key) => key.startsWith("extract:"))
                .length,
            isConsolidating: keys.includes("consolidation"),
        };
    }
    /** Whether a job in either scope holds a live lease, in any Pi process. */
    hasRunning(scope: string, otherScope: string, nowMs: number): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM jobs WHERE scope IN (?,?) AND owner IS NOT NULL AND lease_until > ?",
            )
            .get(scope, otherScope, nowMs);
    }
    /**
     * Whether a job in the scope failed since `sinceMs` and has not succeeded since, in any Pi
     * process. A later success replaces the job's row; a forgotten conversation's failure no
     * longer counts.
     */
    hasRecentFailure(scope: string, sinceMs: number): boolean {
        const keys = this.database
            .prepare(
                "SELECT key FROM jobs WHERE scope = ? AND status IN ('failed','blocked') AND finished_at > ?",
            )
            .all(scope, sinceMs) as { key: string }[];
        return keys.some(
            ({ key }) =>
                !key.startsWith("extract:") ||
                !this.exclusions.isForgotten(
                    scope,
                    key.slice("extract:".length),
                ),
        );
    }
    hasCompleted(scope: string, key: string, fingerprint: string): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM jobs WHERE scope = ? AND key = ? AND fingerprint = ? AND status = 'succeeded'",
            )
            .get(scope, key, fingerprint);
    }
    block(
        scope: string,
        key: string,
        fingerprint: string,
        nowMs: number,
        code: MemoryFailureCode,
    ): void {
        this.database.transaction(() => {
            this.database.ensureScope(scope);
            const row = this.database
                .prepare("SELECT * FROM jobs WHERE scope = ? AND key = ?")
                .get(scope, key) as unknown as JobRow | undefined;
            if (row?.owner && row.lease_until > nowMs) return;
            this.database
                .prepare(`INSERT OR REPLACE INTO jobs(scope,key,fingerprint,attempts,status,finished_at,error)
                VALUES (?,?,?,?,'blocked',?,?)`)
                .run(
                    scope,
                    key,
                    fingerprint,
                    row?.fingerprint === fingerprint ? row.attempts : 0,
                    nowMs,
                    code,
                );
        });
    }
    /** Whether the lease still owns its job: not taken over, expired, or voided by a later epoch. */
    owns(lease: JobLease, nowMs: number): boolean {
        const row = this.database
            .prepare(
                "SELECT owner,lease_until FROM jobs WHERE scope = ? AND key = ?",
            )
            .get(lease.scope, lease.key) as
            | { owner: string; lease_until: number }
            | undefined;
        return (
            row?.owner === lease.owner &&
            row.lease_until > nowMs &&
            this.scopes.epoch(lease.scope) === lease.epoch
        );
    }
    /**
     * Confirms the lease still owns the job right before a model call, then counts the call in
     * today's usage. Only an explicit request calls the model while memory creation is off.
     */
    recordCall(
        lease: JobLease,
        nowMs: number,
        source?: RolloutSource,
        isExplicit = false,
    ): void {
        this.database.transaction(() => {
            // A scope selection can change after the lease was claimed without changing settings.
            if (
                !this.owns(lease, nowMs) ||
                (!isExplicit &&
                    !this.scopes.getSettings(lease.scope).generateMemories) ||
                (source &&
                    this.exclusions.isSourceExcluded(lease.scope, source))
            )
                throw new MemoryFailure("superseded");
            const day = new Date(nowMs).toISOString().slice(0, 10);
            this.database
                .prepare("INSERT OR IGNORE INTO usage(scope,day) VALUES (?,?)")
                .run(lease.scope, day);
            this.database
                .prepare(
                    "UPDATE usage SET calls = calls + 1 WHERE scope = ? AND day = ?",
                )
                .run(lease.scope, day);
        });
    }
    recordUsage(
        scope: string,
        usage: MemoryUsage | undefined,
        nowMs: number,
    ): void {
        if (!usage) return;
        const finite = (value: number | undefined) =>
            Number.isFinite(value) && Number(value) >= 0 ? Number(value) : 0;
        this.database
            .prepare(
                "UPDATE usage SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost = cost + ? WHERE scope = ? AND day = ?",
            )
            .run(
                finite(usage.input) +
                    finite(usage.cacheRead) +
                    finite(usage.cacheWrite),
                finite(usage.output),
                finite(usage.cost?.total),
                scope,
                new Date(nowMs).toISOString().slice(0, 10),
            );
    }
    /** Settles an owned job as succeeded; runs inside the completing transaction. */
    succeed(lease: JobLease, nowMs: number): void {
        this.database
            .prepare(
                "UPDATE jobs SET owner = NULL, status = 'succeeded', finished_at = ?, error = '' WHERE scope = ? AND key = ? AND owner = ?",
            )
            .run(nowMs, lease.scope, lease.key, lease.owner);
    }
    fail(
        lease: JobLease,
        nowMs: number,
        delayMs: number,
        isCancelled: boolean,
        code: MemoryFailureCode = "storage",
    ): void {
        this.database
            .prepare(
                "UPDATE jobs SET owner = NULL, status = ?, retry_at = ?, finished_at = ?, attempts = CASE WHEN ? THEN MAX(0, attempts - 1) ELSE attempts END, error = ? WHERE scope = ? AND key = ? AND owner = ?",
            )
            .run(
                isCancelled ? "cancelled" : "failed",
                nowMs + (isCancelled ? 0 : delayMs),
                nowMs,
                isCancelled ? 1 : 0,
                isCancelled ? "aborted" : code,
                lease.scope,
                lease.key,
                lease.owner,
            );
    }
    /** Deletes a job's row, so the work it did can be done again. */
    forget(scope: string, key: string): void {
        this.database
            .prepare("DELETE FROM jobs WHERE scope = ? AND key = ?")
            .run(scope, key);
    }
    /** Whether the job's result for this input is final: made, or failed with no attempt left. */
    isSettled(
        scope: string,
        key: string,
        fingerprint: string,
        settings: MemorySettings,
    ): boolean {
        const row = this.job(scope, key);
        return (
            row?.fingerprint === fingerprint &&
            (row.status === "succeeded" ||
                (row.status === "failed" &&
                    row.attempts >= settings.maxAttempts))
        );
    }
    /** Records that a session file, at this size and mtime, holds no work for scheduled scans. */
    markScanned(
        scope: string,
        path: string,
        sizeBytes: number,
        modifiedAtMs: number,
    ): void {
        this.database
            .prepare(
                "INSERT OR REPLACE INTO scanned_files(scope,path,size,modified_at,epoch) VALUES (?,?,?,?,?)",
            )
            .run(
                scope,
                path,
                sizeBytes,
                modifiedAtMs,
                this.scopes.epoch(scope),
            );
    }
    /**
     * Whether the file is unchanged since it was marked. Settings, scope, edit and forgetting
     * changes move the epoch, which voids every mark.
     */
    isScanned(
        scope: string,
        path: string,
        sizeBytes: number,
        modifiedAtMs: number,
    ): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM scanned_files WHERE scope = ? AND path = ? AND size = ? AND modified_at = ? AND epoch = ?",
            )
            .get(
                scope,
                path,
                sizeBytes,
                modifiedAtMs,
                this.scopes.epoch(scope),
            );
    }
    /** Voids every scanned-file mark in the scope. */
    clearScanned(scope: string): void {
        this.database
            .prepare("DELETE FROM scanned_files WHERE scope = ?")
            .run(scope);
    }
    /** The latest jobs and days of usage, for status output. */
    recent(scope: string): { jobs: unknown[]; usage: unknown[] } {
        return {
            jobs: this.database
                .prepare(
                    "SELECT key,status,attempts,retry_at,error FROM jobs WHERE scope = ? ORDER BY rowid DESC LIMIT 20",
                )
                .all(scope),
            usage: this.database
                .prepare(
                    "SELECT * FROM usage WHERE scope = ? ORDER BY day DESC LIMIT 7",
                )
                .all(scope),
        };
    }
}
