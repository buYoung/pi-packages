import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isMemoryEnabled } from "../config.js";
import { MemoryRuntime } from "../runtime.js";
import { canonicalCwd } from "../safety.js";
import { type MemoryExposure, RECALL_ENTRY } from "../sources/exposure.js";
import { registerMemoryTools } from "./tools.js";

/**
 * Holds the Pi session's memory runtime. Replaces it when the session, folder or memory scope
 * changes, shows its status, and records which memory context the current request received.
 */
export class RuntimeHost {
    readonly #pi: ExtensionAPI;
    /** Read each time a runtime is created. */
    readonly #agentDir: () => string;
    #runtime: MemoryRuntime | undefined;
    #statusContext: ExtensionContext | undefined;
    #toolsEnabled = false;
    constructor(pi: ExtensionAPI, agentDir: () => string) {
        this.#pi = pi;
        this.#agentDir = agentDir;
        registerMemoryTools(pi, this, false);
    }
    get toolsEnabled(): boolean {
        return this.#toolsEnabled;
    }
    private syncTools(memory: MemoryRuntime): void {
        const enabled = memory.settings().useMemories;
        if (this.#toolsEnabled === enabled) return;
        registerMemoryTools(this.#pi, this, enabled);
        this.#toolsEnabled = enabled;
    }
    /** The runtime in use, if any; events that only stop or settle work do not create one. */
    get current(): MemoryRuntime | undefined {
        return this.#runtime;
    }
    async get(ctx: ExtensionContext): Promise<MemoryRuntime> {
        const runtime = this.#runtime;
        if (
            runtime &&
            (runtime.sessionId !== ctx.sessionManager.getSessionId() ||
                runtime.cwd !== canonicalCwd(ctx.cwd) ||
                runtime.scope !== runtime.store.scopes.scopeFor(ctx.cwd))
        ) {
            await runtime.dispose();
            this.#runtime = undefined;
        }
        if (!this.#runtime) {
            const created = new MemoryRuntime(ctx, this.#agentDir());
            created.onChange = () => {
                if (this.#runtime !== created || !created.isActive()) return;
                this.syncTools(created);
                if (this.#statusContext)
                    this.showEvidence(created, this.#statusContext);
            };
            this.#runtime = created;
        }
        this.#statusContext = ctx;
        this.#runtime.updateContext(ctx);
        this.syncTools(this.#runtime);
        return this.#runtime;
    }
    /** Tools mark only results that fit the output budget; an undelivered result exposes nothing. */
    markRecall(memory: MemoryRuntime, exposure: MemoryExposure): void {
        if (memory.claimRecallMarker(exposure))
            this.#pi.appendEntry(RECALL_ENTRY, { version: 2, exposure });
    }
    showEvidence(memory: MemoryRuntime, ctx: ExtensionContext): void {
        if (!ctx?.hasUI) return;
        let text: string;
        try {
            if (!isMemoryEnabled(memory.settings())) {
                ctx.ui.setStatus?.("pi-codex-memory", undefined);
                return;
            }
            const cited = memory.evidence().citations.valid;
            const parts = ["Memory: on"];
            if (cited) parts.push(`${cited} cited`);
            // Jobs in any session of this scope: creating memories, updating the summary, or failed.
            const activity = memory.activityText();
            if (activity) parts.push(activity);
            text = parts.join(" · ");
        } catch {
            // A busy database must not fail a hook or a tool; the next heartbeat refreshes it.
            return;
        }
        ctx.ui.setStatus?.("pi-codex-memory", text);
    }
    /** Moves this folder to another memory scope and starts a runtime for it. */
    async changeScope(
        memory: MemoryRuntime,
        ctx: ExtensionContext,
        mode: "workspace" | "global",
    ): Promise<void> {
        await memory.cancel();
        memory.store.scopes.selectScope(ctx.cwd, mode);
        await memory.dispose();
        this.#runtime = undefined;
        const replacement = await this.get(ctx);
        replacement.prepareInjection();
        replacement.start();
        this.showEvidence(replacement, ctx);
    }
    /** Ends the runtime at session shutdown; storage closes after its jobs settle. */
    async dispose(): Promise<void> {
        const previous = this.#runtime;
        this.#runtime = undefined;
        await previous?.dispose();
    }
}
