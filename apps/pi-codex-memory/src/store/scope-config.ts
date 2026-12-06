import {
    DEFAULT_SETTINGS,
    type MemorySettings,
    parseSettings,
} from "../config.js";
import { defaultMemoryScope } from "../repositories.js";
import { canonicalCwd } from "../safety.js";
import type { StoreDatabase } from "./database.js";

/**
 * Which scope each folder uses, each scope's settings, and the epoch that voids running jobs when
 * either changes.
 */
export class ScopeConfig {
    constructor(private readonly database: StoreDatabase) {}
    scopeFor(cwd: string): string {
        // Old cwd records/settings are preserved; only an explicit global choice
        // overrides the new default. No migration occurs while resolving a scope.
        return this.selectsGlobal(cwd) ? "global" : defaultMemoryScope(cwd);
    }
    /** Other scopes stop collecting new conversations from a cwd that explicitly selects personal global. */
    selectsGlobal(cwd: string): boolean {
        const selected = this.database
            .prepare("SELECT scope FROM selections WHERE cwd = ?")
            .get(canonicalCwd(cwd)) as { scope: string } | undefined;
        return selected?.scope === "global";
    }
    selectScope(
        cwd: string,
        mode: "workspace" | "global",
        nowMs = Date.now(),
    ): string {
        const scope = mode === "global" ? "global" : defaultMemoryScope(cwd);
        this.database.transaction(() => {
            const old = this.scopeFor(cwd);
            this.database.ensureScope(old);
            this.database.ensureScope(scope);
            this.database
                .prepare(
                    "UPDATE scopes SET generation = generation + 1 WHERE scope = ?",
                )
                .run(old);
            // Sessions in this folder now belong to the other scope; both scopes' jobs restart.
            this.bumpEpoch(old, nowMs, true);
            this.bumpEpoch(scope, nowMs, true);
            if (mode === "global")
                this.database
                    .prepare(
                        "INSERT OR REPLACE INTO selections(cwd,scope) VALUES (?,?)",
                    )
                    .run(canonicalCwd(cwd), scope);
            else
                this.database
                    .prepare("DELETE FROM selections WHERE cwd = ?")
                    .run(canonicalCwd(cwd));
        });
        return scope;
    }
    getSettings(scope: string): MemorySettings {
        const row = this.database
            .prepare("SELECT value FROM settings WHERE scope = ?")
            .get(scope) as { value: string } | undefined;
        return parseSettings(row ? JSON.parse(row.value) : DEFAULT_SETTINGS);
    }
    saveSettings(
        scope: string,
        value: unknown,
        nowMs = Date.now(),
    ): MemorySettings {
        const settings = parseSettings(value);
        this.database.transaction(() => {
            this.database.ensureScope(scope);
            this.database
                .prepare(
                    "INSERT OR REPLACE INTO settings(scope,value) VALUES (?,?)",
                )
                .run(scope, JSON.stringify(settings));
            this.database
                .prepare(
                    "UPDATE scopes SET generation = generation + 1 WHERE scope = ?",
                )
                .run(scope);
            this.bumpEpoch(scope, nowMs, true);
        });
        return settings;
    }
    /**
     * Counts changes that void running jobs: settings, scope selection, edits, forgetting and
     * imports. New memories, notes and expiry do not, so parallel jobs do not void each other.
     */
    epoch(scope: string): number {
        const row = this.database
            .prepare("SELECT value FROM epochs WHERE scope = ?")
            .get(scope) as { value: number } | undefined;
        return row?.value ?? 0;
    }
    /** When the epoch last changed, for example when memory was turned on; 0 if never. */
    epochChangedAt(scope: string): number {
        const row = this.database
            .prepare("SELECT changed_at FROM epochs WHERE scope = ?")
            .get(scope) as { changed_at: number } | undefined;
        return row?.changed_at ?? 0;
    }
    /**
     * Voids running jobs: their leases end now, so no session shows or waits for them. Settings
     * and scope changes also restart the heartbeat period; edits and forgetting do not. Runs
     * inside the caller's transaction.
     */
    bumpEpoch(scope: string, nowMs: number, isHeartbeatChange: boolean): void {
        this.database
            .prepare(
                `INSERT INTO epochs(scope,value,changed_at) VALUES (?,1,?) ON CONFLICT(scope) DO UPDATE SET value = value + 1${isHeartbeatChange ? ", changed_at = excluded.changed_at" : ""}`,
            )
            .run(scope, isHeartbeatChange ? nowMs : 0);
        this.database
            .prepare(
                "UPDATE jobs SET owner = NULL, lease_until = 0, status = 'cancelled', finished_at = ?, attempts = MAX(0, attempts - 1), error = 'superseded' WHERE scope = ? AND owner IS NOT NULL",
            )
            .run(nowMs, scope);
    }
}
