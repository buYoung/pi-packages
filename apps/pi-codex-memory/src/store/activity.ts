import type { StoreDatabase } from "./database.js";

/** How long an open session's heartbeat, and a coordinator's lease, last without renewal. */
export const ACTIVITY_TTL_MS = 90_000;

/** Open-session heartbeats and each scope's coordinator lease, shared by every Pi process. */
export class SessionActivity {
    constructor(private readonly database: StoreDatabase) {}
    heartbeat(
        scope: string,
        sessionId: string,
        owner: string,
        isBusy: boolean,
        nowMs: number,
    ): void {
        this.database
            .prepare(
                "INSERT OR REPLACE INTO activity(scope,session_id,owner,busy,expires_at) VALUES (?,?,?,?,?)",
            )
            .run(
                scope,
                sessionId,
                owner,
                isBusy ? 1 : 0,
                nowMs + ACTIVITY_TTL_MS,
            );
    }
    /** Whether any Pi process with memory on still holds this session open, in any scope. */
    isSessionOpen(sessionId: string, nowMs: number): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM activity WHERE session_id = ? AND expires_at > ?",
            )
            .get(sessionId, nowMs);
    }
    /**
     * Takes or renews the scope's coordinator lease. One Pi process per scope coordinates memory
     * jobs; another takes over once the lease lapses.
     */
    lead(scope: string, owner: string, nowMs: number): boolean {
        return this.database.transaction(() => {
            this.database.ensureScope(scope);
            const row = this.database
                .prepare(
                    "SELECT owner, lease_until FROM coordinators WHERE scope = ?",
                )
                .get(scope) as
                | { owner: string; lease_until: number }
                | undefined;
            if (row && row.owner !== owner && row.lease_until > nowMs)
                return false;
            this.database
                .prepare(
                    "INSERT OR REPLACE INTO coordinators(scope,owner,lease_until) VALUES (?,?,?)",
                )
                .run(scope, owner, nowMs + ACTIVITY_TTL_MS);
            return true;
        });
    }
    /** Removes heartbeats and leases a crashed or killed Pi process left behind. */
    purgeExpired(nowMs: number): void {
        this.database
            .prepare("DELETE FROM activity WHERE expires_at <= ?")
            .run(nowMs);
        this.database
            .prepare("DELETE FROM coordinators WHERE lease_until <= ?")
            .run(nowMs);
    }
    releaseLead(owner: string): void {
        this.database
            .prepare("DELETE FROM coordinators WHERE owner = ?")
            .run(owner);
    }
    releaseHeartbeat(owner: string): void {
        this.database
            .prepare("DELETE FROM activity WHERE owner = ?")
            .run(owner);
    }
    isBusy(scope: string, sessionId: string, nowMs: number): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM activity WHERE scope = ? AND session_id = ? AND busy = 1 AND expires_at > ?",
            )
            .get(scope, sessionId, nowMs);
    }
}
