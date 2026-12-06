import { workspaceScope } from "../safety.js";
import type { StoreDatabase } from "./database.js";
import { type RolloutSource, sourceSessionId } from "./memory-record.js";
import type { ScopeConfig } from "./scope-config.js";

/** Tombstones, and the scope rules that keep a source from becoming memory in a scope. */
export class SourceExclusions {
    constructor(
        private readonly database: StoreDatabase,
        private readonly scopes: Pick<ScopeConfig, "selectsGlobal">,
    ) {}
    isForgotten(scope: string, sourceId: string): boolean {
        return !!this.database
            .prepare(
                "SELECT 1 FROM tombstones WHERE scope = ? AND source_id = ?",
            )
            .get(scope, sourceId);
    }
    /** Forgetting a memory excludes its whole session; retention excludes only its own part. */
    isSourceExcluded(scope: string, source: RolloutSource): boolean {
        const isForgotten = (target: string) =>
            this.isForgotten(target, sourceSessionId(source)) ||
            this.isForgotten(target, source.id);
        return (
            isForgotten(scope) ||
            (scope !== "global" && this.scopes.selectsGlobal(source.cwd)) ||
            (scope.startsWith("repository-") &&
                ((source.repository?.scope ?? workspaceScope(source.cwd)) !==
                    scope ||
                    isForgotten(workspaceScope(source.cwd))))
        );
    }
    /** Leaves a tombstone; returns 1 when it is new and 0 when the source was already excluded. */
    exclude(scope: string, sourceId: string): number {
        return Number(
            this.database
                .prepare(
                    "INSERT OR IGNORE INTO tombstones(scope,source_id) VALUES (?,?)",
                )
                .run(scope, sourceId).changes,
        );
    }
    /** Every source ID excluded in either scope. */
    excludedIn(scope: string, otherScope: string): Set<string> {
        return new Set(
            (
                this.database
                    .prepare(
                        "SELECT source_id FROM tombstones WHERE scope IN (?,?)",
                    )
                    .all(scope, otherScope) as { source_id: string }[]
            ).map((row) => row.source_id),
        );
    }
    count(scope: string): number {
        return (
            this.database
                .prepare(
                    "SELECT COUNT(*) AS count FROM tombstones WHERE scope = ?",
                )
                .get(scope) as { count: number }
        ).count;
    }
}
