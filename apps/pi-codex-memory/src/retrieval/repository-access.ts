import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
    type RegisteredRepository,
    repositoryLabel,
    repositoryPath,
} from "../repositories.js";
import { abortable, createMemoryMasker } from "../safety.js";
import type { MemoryStore } from "../store/memory-store.js";

/** Owns request-local read consent; persistent, directional grants remain in the store. */
export class RepositoryAccess {
    private request = new AbortController();
    private readonly mask = createMemoryMasker();
    private readonly grants = new Map<string, number>();
    private readonly pending = new Map<string, Promise<void>>();
    constructor(
        private readonly store: MemoryStore,
        readonly scope: string,
        private readonly lifetime: AbortSignal,
    ) {}
    beginRequest(): void {
        this.endRequest();
        this.request = new AbortController();
    }
    endRequest(): void {
        this.request.abort();
        this.grants.clear();
        this.pending.clear();
    }
    canRead(scope: string): boolean {
        if (
            this.lifetime.aborted ||
            !this.store.scopes.getSettings(this.scope).useMemories ||
            !this.store.scopes.getSettings(scope).useMemories
        )
            return false;
        if (scope === this.scope) return true;
        if (!this.store.repositories.get(scope)) return false;
        const link = this.store.repositories.readLink(this.scope, scope);
        return (
            link.isEnabled ||
            (!this.request.signal.aborted &&
                this.grants.get(scope) === link.revision)
        );
    }
    catalog(maxResults = 20) {
        if (
            !Number.isSafeInteger(maxResults) ||
            maxResults < 1 ||
            maxResults > 100
        )
            throw new Error("max_results must be between 1 and 100.");
        if (!this.store.scopes.getSettings(this.scope).useMemories)
            throw new Error(
                "Memory is disabled. The user can turn it on in /codex-memory.",
            );
        const values = this.store.repositories
            .list()
            .filter((repository) => this.canRead(repository.scope));
        return {
            current_scope: this.scope,
            repositories: values
                .slice(0, maxResults)
                .map((repository) => this.describe(repository)),
            truncated: values.length > maxResults,
        };
    }
    describe(
        repository: Pick<
            RegisteredRepository,
            "scope" | "name" | "commonDirectory"
        >,
        worktreeRoot?: string,
    ) {
        return {
            id: repository.scope,
            name: this.mask(repository.name),
            common_directory: this.mask(repository.commonDirectory),
            ...(worktreeRoot ? { worktree_root: this.mask(worktreeRoot) } : {}),
        };
    }
    async authorize(
        selector: string | undefined,
        path: string | undefined,
        ctx: ExtensionContext,
        callerSignal?: AbortSignal,
    ): Promise<string> {
        const signal = AbortSignal.any([
            this.lifetime,
            ...(callerSignal ? [callerSignal] : []),
            ...(ctx.signal ? [ctx.signal] : []),
        ]);
        signal.throwIfAborted();
        if (!this.store.scopes.getSettings(this.scope).useMemories)
            throw new Error(
                "Memory is disabled. The user can turn it on in /codex-memory.",
            );
        const qualified = path ? repositoryPath(path) : undefined;
        const repository =
            selector !== undefined
                ? this.store.repositories.resolve(selector)
                : qualified
                  ? this.store.repositories.get(qualified.scope)
                  : undefined;
        if ((selector !== undefined || qualified) && !repository)
            throw new Error(
                "Unknown repository. Add it in /codex-memory-settings under Other repositories first.",
            );
        if (qualified && repository?.scope !== qualified.scope)
            throw new Error(
                "The path and repository selector refer to different scopes.",
            );
        const target = repository?.scope ?? this.scope;
        if (!this.store.scopes.getSettings(target).useMemories)
            throw new Error("Memory use is disabled in the target repository.");
        if (this.canRead(target)) return target;
        if (!repository || !ctx.hasUI)
            throw new Error(
                "Cross-repository memory needs a confirmed read connection or an interactive confirmation.",
            );
        const requestSignal = AbortSignal.any([signal, this.request.signal]);
        requestSignal.throwIfAborted();
        let pending = this.pending.get(target);
        if (!pending) {
            const revision = this.store.repositories.readLink(
                this.scope,
                target,
            ).revision;
            pending = (async () => {
                const accepted = await abortable(
                    ctx.ui.confirm(
                        `Read ${repository.name}'s memory?`,
                        `${repositoryLabel(repository)}\nAllows reading for this request only. Memories are not merged or changed. To allow it every time, open /codex-memory-settings and choose Other repositories.`,
                        { signal: requestSignal },
                    ),
                    requestSignal,
                );
                requestSignal.throwIfAborted();
                if (!accepted)
                    throw new Error("Cross-repository read was not confirmed.");
                if (
                    this.store.repositories.readLink(this.scope, target)
                        .revision !== revision ||
                    !this.store.scopes.getSettings(target).useMemories ||
                    !this.store.scopes.getSettings(this.scope).useMemories
                )
                    throw new Error(
                        "Memory access settings changed during confirmation.",
                    );
                this.grants.set(target, revision);
            })();
            this.pending.set(target, pending);
            const owned = pending;
            const clear = () => {
                if (this.pending.get(target) === owned)
                    this.pending.delete(target);
            };
            void owned.then(clear, clear);
        }
        await abortable(pending, requestSignal);
        requestSignal.throwIfAborted();
        if (!this.canRead(target))
            throw new Error("Memory read permission is no longer valid.");
        return target;
    }
}
