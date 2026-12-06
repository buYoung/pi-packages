import { isAbsolute } from "node:path";
import { MemoryUserError } from "../failure.js";
import {
    findRepository,
    type RegisteredRepository,
    type RepositoryLocation,
    repositoryScope,
} from "../repositories.js";
import { canonicalCwd } from "../safety.js";
import type { StoreDatabase } from "./database.js";

/** Registered repositories and the one-way read links between scopes. */
export class RepositoryRegistry {
    constructor(private readonly database: StoreDatabase) {}
    register(repository: RepositoryLocation): void {
        if (repository.scope !== repositoryScope(repository.commonDirectory))
            throw new Error("Invalid repository identity.");
        this.database.transaction(() => {
            this.database.ensureScope(repository.scope);
            const prior = this.get(repository.scope);
            const worktreeRoots = [
                ...new Set([
                    ...(prior?.worktreeRoots ?? []),
                    repository.worktreeRoot,
                ]),
            ];
            this.database
                .prepare(
                    "INSERT OR REPLACE INTO repositories(scope,value) VALUES (?,?)",
                )
                .run(
                    repository.scope,
                    JSON.stringify({
                        scope: repository.scope,
                        name: repository.name,
                        commonDirectory: repository.commonDirectory,
                        worktreeRoots,
                        sessionDirectories: prior?.sessionDirectories ?? [],
                    }),
                );
        });
    }
    registerSessionDirectory(scope: string, directory: string): void {
        this.database.transaction(() => {
            const repository = this.get(scope);
            if (!repository) throw new Error("Unknown repository.");
            const sessionDirectories = [
                ...new Set([
                    ...(repository.sessionDirectories ?? []),
                    canonicalCwd(directory),
                ]),
            ];
            this.database
                .prepare("UPDATE repositories SET value = ? WHERE scope = ?")
                .run(
                    JSON.stringify({ ...repository, sessionDirectories }),
                    scope,
                );
        });
    }
    list(): RegisteredRepository[] {
        return (
            this.database
                .prepare("SELECT value FROM repositories ORDER BY scope")
                .all() as { value: string }[]
        ).map((row) => JSON.parse(row.value) as RegisteredRepository);
    }
    /** Exact lookup for internal scope IDs; a repository name never stands in for an unregistered or non-repository scope. */
    get(scope: string): RegisteredRepository | undefined {
        const row = this.database
            .prepare("SELECT value FROM repositories WHERE scope = ?")
            .get(scope) as { value: string } | undefined;
        return row
            ? (JSON.parse(row.value) as RegisteredRepository)
            : undefined;
    }
    /** Resolves a user-supplied repository selector: scope ID, unique name, or registered root path. */
    resolve(selector: string): RegisteredRepository | undefined {
        const repositories = this.list();
        const exact = repositories.find(
            (repository) => repository.scope === selector,
        );
        if (exact) return exact;
        if (isAbsolute(selector)) {
            const canonical = canonicalCwd(selector);
            const common = repositories.find(
                (repository) =>
                    repository.commonDirectory === canonical &&
                    repositoryScope(canonical) === repository.scope,
            );
            if (common) return common;
            const location = findRepository(selector);
            const live = repositories.find(
                (repository) => repository.scope === location?.scope,
            );
            if (live) return live;
        }
        const matches = repositories.filter(
            (repository) =>
                repository.name === selector ||
                (repository.commonDirectory === selector &&
                    repositoryScope(selector) === repository.scope) ||
                (repository.worktreeRoots.includes(selector) &&
                    findRepository(selector)?.scope === repository.scope),
        );
        if (matches.length > 1)
            throw new Error(
                "Ambiguous repository name. Use its exact scope ID or registered root path.",
            );
        return matches[0];
    }
    readLink(
        sourceScope: string,
        targetScope: string,
    ): { isEnabled: boolean; revision: number } {
        const row = this.database
            .prepare(
                "SELECT enabled,revision FROM repository_reads WHERE source_scope = ? AND target_scope = ?",
            )
            .get(sourceScope, targetScope) as
            | { enabled: number; revision: number }
            | undefined;
        return { isEnabled: row?.enabled === 1, revision: row?.revision ?? 0 };
    }
    setReadLink(
        sourceScope: string,
        targetScope: string,
        isEnabled: boolean,
    ): void {
        if (sourceScope === targetScope || !this.get(targetScope))
            throw new MemoryUserError(
                "Select a different registered repository.",
            );
        this.database.transaction(() => {
            this.database.ensureScope(sourceScope);
            this.database
                .prepare(`INSERT INTO repository_reads(source_scope,target_scope,enabled,revision) VALUES(?,?,?,1)
                ON CONFLICT(source_scope,target_scope) DO UPDATE SET enabled=excluded.enabled,revision=revision+1`)
                .run(sourceScope, targetScope, isEnabled ? 1 : 0);
        });
    }
}
