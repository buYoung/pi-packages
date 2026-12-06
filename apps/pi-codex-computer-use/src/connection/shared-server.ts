import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BridgeLog } from "../log.js";
import { discoverRuntime, type RuntimePlan } from "../runtime/discovery.js";
import type { FeatureState } from "../settings/settings.js";
import {
    type BridgeConnection,
    composeEnvironment,
    type ElicitationHandler,
    openConnection,
} from "./connection.js";
import {
    catalogKey,
    isSameCatalog,
    type ToolCatalog,
    type ToolCatalogStore,
} from "./tool-catalog.js";

const STATUS_KEY = "codex-computer-use";

type NotifyType = "info" | "warning" | "error";

function statusText(state: FeatureState, server: string): string {
    const flag = (value: boolean) => (value ? "on" : "off");
    return `codex-cua: computer ${flag(state.computerUse)} · browser ${flag(state.browserUse)} · ${server}`;
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Settles with `promise`, or rejects with the abort reason once `signal` aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        promise
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", onAbort));
    });
}

export interface SharedServerOptions {
    log: BridgeLog;
    catalogStore: ToolCatalogStore;
    elicitationHandler: ElicitationHandler;
    /** The feature flags as currently loaded for the session. */
    getFeatureState(): FeatureState;
    /** Reports a lifecycle problem to the session. */
    notify(message: string, type: NotifyType): void;
    /** The catalog to register tools from changed (a live connection, a cached catalog, or none). */
    onCatalogChange(catalog: ToolCatalog | undefined): void;
}

/**
 * Owns the session's one shared `cua_repl` connection and its footer status. `prepare` replaces the
 * server for the current feature flags: it starts on the first tool call when a cached tool catalog
 * matches the runtime plan and flags, and right away otherwise. An old connection's exit never clears
 * its replacement, and a start that finishes after a stop closes its own server.
 */
export class SharedServer {
    private current: BridgeConnection | undefined;
    /** Tools registered from a cached catalog while the server waits for the first tool call. */
    private standby: (ToolCatalog & { key: string }) | undefined;
    private pendingStart: Promise<BridgeConnection | undefined> | undefined;
    /** Advanced by every stop, so a start finishing after one closes its own server. */
    private generation = 0;
    private problem: string | undefined;
    private pendingNotification: Promise<unknown> | undefined;

    constructor(private readonly options: SharedServerOptions) {}

    get connection(): BridgeConnection | undefined {
        return this.current;
    }

    /** The live connection, or the cached catalog its tools were registered from. */
    get catalog(): ToolCatalog | undefined {
        return this.current ?? this.standby;
    }

    isRunning(): boolean {
        return Boolean(this.current && !this.current.isClosed());
    }

    describe(): string {
        if (this.current && !this.current.isClosed()) {
            const trusted =
                this.current.environment.trustedServiceKeys.join(",");
            return `running (pid ${this.current.pid ?? "?"}, surfaces ${this.current.environment.surfaces || "(none)"}, trusted services ${trusted || "launcher default"}, since ${this.current.startedAt})`;
        }
        const state = this.options.getFeatureState();
        if (!state.computerUse && !state.browserUse)
            return "not started (both features are off)";
        if (this.problem) return `not running: ${this.problem}`;
        if (this.standby)
            return this.pendingStart
                ? "starting"
                : "ready; starts on the first tool call";
        return "not started";
    }

    private shortStatus(): string {
        return this.current && !this.current.isClosed()
            ? "running"
            : this.problem
              ? "error"
              : this.standby
                ? "ready"
                : "off";
    }

    private applyStatus(ctx: ExtensionContext): void {
        ctx.ui.setStatus(
            STATUS_KEY,
            statusText(this.options.getFeatureState(), this.shortStatus()),
        );
    }

    private refreshTools(): void {
        this.options.onCatalogChange(this.catalog);
    }

    /**
     * Returns the running connection, starting the server first when tools were registered from a
     * cached catalog. Rejects only when `signal` aborts while the server starts.
     */
    async connect({
        signal,
        ctx,
    }: {
        signal?: AbortSignal;
        ctx: ExtensionContext;
    }): Promise<BridgeConnection | undefined> {
        if (this.current && !this.current.isClosed()) return this.current;
        if (!this.pendingStart) {
            if (!this.standby) return undefined;
            const starting: Promise<BridgeConnection | undefined> = this.launch(
                ctx,
                this.standby.plan,
                this.standby.state,
                "first tool call",
                this.standby.key,
            ).finally(() => {
                if (this.pendingStart === starting)
                    this.pendingStart = undefined;
            });
            this.pendingStart = starting;
        }
        return signal
            ? untilAborted(this.pendingStart, signal)
            : this.pendingStart;
    }

    /** The next stop waits briefly for this notification (only the latest one) before closing. */
    trackPendingNotification(notification: Promise<unknown>): void {
        const pending = notification.finally(() => {
            if (this.pendingNotification === pending)
                this.pendingNotification = undefined;
        });
        this.pendingNotification = pending;
    }

    async stop(reason: string): Promise<void> {
        const { log } = this.options;
        this.generation += 1;
        this.pendingStart = undefined;
        const current = this.current;
        if (!current) return;
        this.current = undefined;
        // Give an in-flight turn_ended a moment so a quitting session still notifies the runtime.
        if (this.pendingNotification) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    this.pendingNotification,
                    new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, 3_000);
                        timer.unref();
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        }
        log.write("server-stop", { reason, pid: current.pid });
        try {
            await current.close();
        } catch (error) {
            log.write("server-stop-failed", {
                reason,
                error: describeError(error),
            });
            this.options.notify(
                `Codex Computer Use could not stop the cua_repl server: ${describeError(error)}`,
                "error",
            );
        }
    }

    private async launch(
        ctx: ExtensionContext,
        plan: RuntimePlan,
        state: FeatureState,
        reason: string,
        key: string,
    ): Promise<BridgeConnection | undefined> {
        const { log } = this.options;
        const startedGeneration = this.generation;
        let opened: BridgeConnection;
        try {
            opened = await openConnection({
                plan,
                state,
                log,
                elicitationHandler: this.options.elicitationHandler,
            });
        } catch (error) {
            if (startedGeneration !== this.generation) return undefined;
            this.standby = undefined;
            this.problem = describeError(error);
            log.write("server-start-failed", { reason, error: this.problem });
            this.options.notify(
                `Codex Computer Use could not start the cua_repl server: ${this.problem}`,
                "error",
            );
            this.refreshTools();
            this.applyStatus(ctx);
            return undefined;
        }
        if (startedGeneration !== this.generation) {
            // The session stopped or replaced the server while this one was starting.
            log.write("server-stop", {
                reason: `superseded while starting: ${reason}`,
                pid: opened.pid,
            });
            await opened.close().catch((error: unknown) =>
                log.write("server-stop-failed", {
                    reason,
                    error: describeError(error),
                }),
            );
            return undefined;
        }
        this.current = opened;
        opened.onClose(() => {
            if (this.current !== opened) return;
            this.current = undefined;
            this.problem = "the cua_repl server exited";
            log.write("server-closed-unexpectedly", { pid: opened.pid });
            this.refreshTools();
            this.applyStatus(ctx);
            this.options.notify(
                "Codex Computer Use: the cua_repl server exited; its tools are hidden until the next restart.",
                "warning",
            );
        });
        const cached = this.standby;
        this.standby = undefined;
        // Tools registered from a matching cache already carry these definitions.
        if (!cached || !isSameCatalog(cached, opened)) {
            if (cached) log.write("tool-catalog-changed", { reason });
            this.refreshTools();
            this.options.catalogStore
                .save(key, opened)
                .catch((error: unknown) =>
                    log.write("tool-catalog-save-failed", {
                        error: describeError(error),
                    }),
                );
        }
        this.applyStatus(ctx);
        return opened;
    }

    /** Stops the current server, then prepares one for the current feature flags. */
    async prepare(ctx: ExtensionContext, reason: string): Promise<void> {
        const { log } = this.options;
        await this.stop(`restart: ${reason}`);
        this.problem = undefined;
        this.standby = undefined;
        const state = this.options.getFeatureState();
        if (!state.computerUse && !state.browserUse) {
            log.write("server-not-started", {
                reason,
                cause: "both features off",
            });
            this.refreshTools();
            this.applyStatus(ctx);
            return;
        }
        const discovery = await discoverRuntime();
        if (discovery.kind === "unavailable") {
            this.problem = discovery.message;
            log.write("server-not-started", {
                reason,
                cause: discovery.reason,
                message: discovery.message,
            });
            this.options.notify(
                `Codex Computer Use: ${discovery.message}`,
                "error",
            );
            this.refreshTools();
            this.applyStatus(ctx);
            return;
        }
        const key = catalogKey(discovery, state);
        const cached = await this.options.catalogStore.load(key);
        if (cached) {
            // Most sessions never call these tools; start the server only when one does.
            this.standby = {
                plan: discovery,
                state,
                environment: composeEnvironment(discovery, state),
                ...cached,
                key,
            };
            log.write("server-deferred", {
                reason,
                cause: "starts on the first tool call",
            });
            this.refreshTools();
            this.applyStatus(ctx);
            return;
        }
        await this.launch(ctx, discovery, state, reason, key);
    }
}
