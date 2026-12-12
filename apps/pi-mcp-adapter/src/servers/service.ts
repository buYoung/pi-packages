/**
 * The servers of the current session and their connections.
 *
 * A session has the servers from `mcp.json` and the servers extensions register with
 * `pi.registerMcpServer()`; a server in `mcp.json` takes precedence over a registered server of the
 * same name. Connections run in the background, owned by this service: shutdown ends the session's
 * lifetime first, so pending work stops on it, and then waits for that work. Callers wait for the
 * servers they need, and `/mcp` changes servers through the operations here.
 *
 * The service builds the session's server list and runs the steps of each operation in order. It
 * works with the current session and its listeners (session.ts), the connection attempts
 * (attempts.ts), sign-ins (sign-ins.ts), and the servers' tools in the registry (tool-sync.ts).
 */

import type { ModelRegistry, RegisteredMcpServer } from "@earendil-works/pi-coding-agent";
import { Context, Effect, Fiber, FiberSet, Layer, Option } from "effect";
import type { McpSignInPrompt } from "../auth/sign-in.ts";
import type { LoadedMcpConfig, McpServerConfigPatch } from "../config/files.ts";
import { type McpExposure, type McpServerEntry, mcpNamespace, validateMcpServerConfig } from "../config/schema.ts";
import { errorMessage, fromSync } from "../shared/effects.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { MCP_RESOURCE_TOOLS } from "../tools/resources.ts";
import { createConnectionAttempts } from "./attempts.ts";
import { ClientLoader } from "./loader.ts";
import { hasDirectTools, isEnabled, type McpServer, reachesServer } from "./server.ts";
import { createSessionState, recordOf, type ServerRecord, type Session } from "./session.ts";
import { createSignIns } from "./sign-ins.ts";
import { createToolSync } from "./tool-sync.ts";

/** The servers extensions registered, as pi keeps them. */
export interface ServerRegistrationsShape {
  readonly list: Effect.Effect<readonly RegisteredMcpServer[]>;
}

export class ServerRegistrations extends Context.Service<ServerRegistrations, ServerRegistrationsShape>()(
  "pi-mcp-adapter/ServerRegistrations",
) {}

export interface SessionInput {
  readonly cwd: string;
  /** Resolves the tokens of `auth.provider`. */
  readonly modelRegistry: ModelRegistry;
  readonly config: LoadedMcpConfig;
}

export interface StartupReport {
  /** Runs once the startup connections connected or failed, unless the session ended meanwhile. */
  readonly onSettled: Effect.Effect<void>;
  /** Runs instead when the MCP client cannot be loaded. */
  readonly onLoadFailed: (error: unknown) => Effect.Effect<void>;
}

export interface RegistrationSteps {
  /** Runs first, with registrations rejected since the last change. */
  readonly onRejected: (errors: readonly string[]) => Effect.Effect<void>;
  /** Runs once the list has the new registrations, before their servers connect. */
  readonly onListChanged: Effect.Effect<void>;
}

/** The servers that connected after a registration change, or the failure to load the MCP client. */
export type RegistrationOutcome = { readonly connected: readonly McpServer[] } | { readonly loadError: unknown };

/** A tool call that may need servers to be connected before it runs. */
export interface ToolCall {
  readonly toolName: string;
  /** What the tool reaches (see `ToolDefinition.reachesTools`), read only when servers are connecting. */
  readonly reach: () => "all" | readonly string[] | undefined;
}

export interface ServersShape {
  /** Start a session with its config and the current registrations. Connects nothing yet. */
  readonly openSession: (input: SessionInput) => Effect.Effect<void>;
  /** Connect the session's enabled servers in the background; `report` hears when they are done. */
  readonly connectAtStartup: (report: StartupReport) => Effect.Effect<void>;
  /** End the session, close its connections, and wait for its background work. */
  readonly closeSession: Effect.Effect<void>;
  /**
   * Apply changed registrations: servers unregistered or registered with a new config are dropped, and
   * new ones are added and connected. Undefined when the session already ended.
   */
  readonly syncRegistrations: (steps: RegistrationSteps) => Effect.Effect<RegistrationOutcome | undefined>;
  readonly list: Effect.Effect<readonly McpServer[]>;
  readonly find: (name: string) => Effect.Effect<McpServer | undefined>;
  /** Errors in the config files and rejected registrations. */
  readonly configErrors: Effect.Effect<readonly string[]>;
  /** Registered servers that `mcp.json` overrides. */
  readonly overridden: Effect.Effect<readonly string[]>;
  /** Whether the project is trusted, so changes can be saved to its `mcp.json`. */
  readonly hasProjectConfig: Effect.Effect<boolean>;
  readonly autoEnableCodemode: Effect.Effect<boolean>;
  /** Aborted when the current session ends. */
  readonly lifetime: Effect.Effect<AbortSignal>;
  /** Call `listener` when a server, its connection, or the list changes. Returns the unsubscribe function. */
  readonly subscribe: (listener: () => void) => Effect.Effect<() => void>;
  /** Completes when the startup connections are done. */
  readonly awaitStartup: Effect.Effect<void>;
  /**
   * The first time in a session, wait up to the startup wait for servers whose tools are declared to
   * the model. False when some are still connecting.
   */
  readonly waitForDirectServers: Effect.Effect<boolean>;
  /** Wait for the servers a tool call may reach, or until `signal` aborts. */
  readonly waitForCall: (call: ToolCall, signal: AbortSignal | undefined) => Effect.Effect<void>;
  /** Returns an error message when reconnecting failed. */
  readonly reconnect: (server: McpServer) => Effect.Effect<string | undefined>;
  /**
   * Returns an error message when the config could not be saved; connection errors show in the state.
   * `isProjectOverride` saves the change as an override in the project `mcp.json`. Fails when the MCP
   * client cannot be loaded.
   */
  readonly setEnabled: (
    server: McpServer,
    shouldEnable: boolean,
    isProjectOverride?: boolean,
  ) => Effect.Effect<string | undefined, unknown>;
  /** Returns an error message when the config could not be saved. */
  readonly setExposure: (server: McpServer, exposure: McpExposure) => Effect.Effect<string | undefined>;
  /** Sign in, then reconnect. Returns an error message on failure. `cancel` or the session's end stops it. */
  readonly signIn: (
    server: McpServer,
    prompt: McpSignInPrompt,
    cancel?: AbortSignal,
  ) => Effect.Effect<string | undefined, unknown>;
  /** Remove the stored credentials and disconnect. Returns whether credentials were stored. */
  readonly signOut: (server: McpServer) => Effect.Effect<boolean, unknown>;
  /**
   * Reconnect servers that need a sign-in when their credentials were stored since, for example by
   * `pi mcp login` in another process. Returns whether any server reconnected.
   */
  readonly reconnectSignedIn: Effect.Effect<boolean>;
  /**
   * Run `operation` on `server` in the background, so a menu stays usable while it opens or closes a
   * connection. `onDone` gets its result unless the session ended, the server was removed, or another
   * attempt to connect it started meanwhile.
   */
  readonly runInBackground: (
    server: McpServer,
    operation: Effect.Effect<string | undefined, unknown>,
    onDone: (message: string | undefined) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

export class Servers extends Context.Service<Servers, ServersShape>()("pi-mcp-adapter/Servers") {}

export interface ServersSettings {
  /**
   * Saves `/mcp` changes to the server's config file: its project `override` when set, else its
   * `source`.
   */
  readonly updateConfig: (entry: McpServerEntry, patch: McpServerConfigPatch) => void;
  /**
   * How long the first prompt waits for servers with `direct` tools that are still connecting at
   * startup, in milliseconds.
   */
  readonly startupWaitMs: number;
}

/** The next macrotask, so the first render happens before the MCP client loads. */
const afterRender = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});

export const ServersLive = (settings: ServersSettings) =>
  Layer.effect(
    Servers,
    Effect.gen(function* () {
      const registry = yield* ToolRegistry;
      const loader = yield* ClientLoader;
      const registrations = yield* ServerRegistrations;
      /** Connections, `/mcp` actions, and sign-ins, which shutdown waits for. */
      const fibers = yield* FiberSet.make<unknown, unknown>();
      const runFork = yield* FiberSet.runtime(fibers)<never>();
      const state = createSessionState();
      const tools = createToolSync(registry, state);
      const signIns = createSignIns({ loader, state, tools, fibers });
      const attempts = createConnectionAttempts({
        state,
        loader,
        tools,
        signIns,
        fibers,
        fork: (work) => {
          runFork(work);
        },
      });

      /**
       * Servers extensions registered, except names `mcp.json` defines, which take precedence. Pi validates
       * registrations without the settings it does not know, such as `maxOutputBytes`, so they are validated
       * again; invalid ones are left out and returned as `errors`.
       */
      const registeredServers = Effect.map(registrations.list, (registered) => {
        const servers: ServerRecord[] = [];
        const overridden: string[] = [];
        const errors: string[] = [];
        for (const { name, config: registeredConfig, extensionPath } of registered) {
          const configured = state.current.configuredEntries.find(
            (entry) => mcpNamespace(entry.name) === mcpNamespace(name),
          );
          if (configured) {
            overridden.push(
              `"${name}" registered by ${extensionPath} is overridden by "${configured.name}" in ${configured.source}`,
            );
            continue;
          }
          const config = validateMcpServerConfig(name, registeredConfig);
          if (typeof config === "string") {
            errors.push(`${extensionPath}: ${config}`);
            continue;
          }
          servers.push({
            entry: { name, config, source: extensionPath, scope: "extension" },
            registeredConfig: JSON.stringify(registeredConfig),
          });
        }
        return { servers, overridden, errors };
      });

      /**
       * Save a config change; returns an error message when the file could not be updated. Changes to
       * registered servers only apply to the current session.
       */
      const saveConfig = (server: ServerRecord, patch: McpServerConfigPatch, isProjectOverride = false) =>
        Effect.suspend(() => {
          const override = isProjectOverride ? state.current.projectConfig : server.entry.override;
          const entry = override ? { ...server.entry, override } : server.entry;
          const save = entry.scope === "extension" ? Effect.void : fromSync(() => settings.updateConfig(entry, patch));
          return save.pipe(
            Effect.map((): string | undefined => {
              server.entry = { ...entry, config: { ...entry.config, ...patch } };
              return undefined;
            }),
            Effect.catch((error) =>
              Effect.succeed(`Could not update ${entry.override ?? entry.source}: ${errorMessage(error)}`),
            ),
          );
        });

      return {
        openSession: ({ cwd, modelRegistry, config }) =>
          Effect.gen(function* () {
            const next: Session = {
              lifetime: new AbortController(),
              cwd,
              modelRegistry,
              configuredEntries: config.servers,
              configErrors: config.errors,
              projectConfig: config.projectConfig,
              autoEnableCodemode: config.autoEnableCodemode ?? true,
              maxOutputBytes: config.maxOutputBytes,
              registrationErrors: [],
              overridden: [],
              servers: [],
              hasWaitedForStartup: false,
            };
            state.open(next);
            const registered = yield* registeredServers;
            next.overridden = registered.overridden;
            next.registrationErrors = registered.errors;
            next.servers = [...config.servers.map((entry) => ({ entry })), ...registered.servers];
            state.emitChange();
          }),

        connectAtStartup: (report) =>
          Effect.gen(function* () {
            const current = state.current;
            const { signal } = current.lifetime;
            const enabled = current.servers.filter(isEnabled);
            if (enabled.length === 0) return yield* report.onSettled;
            // The MCP client loads only now, so sessions without servers never pay for it.
            const loading = yield* FiberSet.run(fibers, Effect.andThen(afterRender, loader.load));
            const started = yield* Effect.forEach(enabled, (server) => attempts.start(server, Fiber.join(loading)));
            current.startup = yield* FiberSet.run(
              fibers,
              Effect.forEach(started, Fiber.join, { discard: true }).pipe(
                Effect.matchEffect({
                  onSuccess: () => (signal.aborted ? Effect.void : report.onSettled),
                  onFailure: report.onLoadFailed,
                }),
              ),
            );
          }),

        closeSession: Effect.gen(function* () {
          const current = state.current;
          current.lifetime.abort();
          const closing = current.servers;
          current.servers = [];
          state.emitChange();
          yield* attempts.close(closing);
          yield* FiberSet.awaitEmpty(fibers);
        }),

        syncRegistrations: (steps) =>
          Effect.gen(function* () {
            const current = state.current;
            const { signal } = current.lifetime;
            if (signal.aborted) return undefined;
            const registered = yield* registeredServers;
            current.overridden = registered.overridden;
            const rejected = registered.errors.filter((error) => !current.registrationErrors.includes(error));
            current.registrationErrors = registered.errors;
            if (rejected.length > 0) yield* steps.onRejected(rejected);
            const next = new Map(registered.servers.map((server) => [server.entry.name, server]));
            // Unregistered servers and re-registered ones with a new config are dropped; the latter come back below.
            const removed = current.servers.filter(
              (server) =>
                server.entry.scope === "extension" &&
                next.get(server.entry.name)?.registeredConfig !== server.registeredConfig,
            );
            current.servers = current.servers.filter((server) => !removed.includes(server));
            for (const server of removed) yield* tools.hideTools(server.entry.name);
            const added = registered.servers.filter((server) => !state.find(server.entry.name));
            current.servers.push(...added);
            state.emitChange();
            yield* steps.onListChanged;
            yield* attempts.close(removed);
            const connecting = added.filter(isEnabled);
            if (signal.aborted || connecting.length === 0) return { connected: [] };
            const started = yield* Effect.forEach(connecting, (server) => attempts.start(server));
            const joined = yield* Effect.result(Effect.forEach(started, Fiber.join, { discard: true }));
            if (joined._tag === "Failure") return { loadError: joined.failure };
            if (signal.aborted) {
              yield* attempts.close(connecting);
              return undefined;
            }
            return { connected: connecting };
          }),

        list: Effect.sync(() => [...state.current.servers]),
        find: (name) => Effect.sync(() => state.find(name)),
        configErrors: Effect.sync(() => [...state.current.configErrors, ...state.current.registrationErrors]),
        overridden: Effect.sync(() => state.current.overridden),
        hasProjectConfig: Effect.sync(() => state.current.projectConfig !== undefined),
        autoEnableCodemode: Effect.sync(() => state.current.autoEnableCodemode),
        lifetime: Effect.sync(() => state.current.lifetime.signal),
        subscribe: (listener) => Effect.sync(() => state.subscribe(listener)),

        awaitStartup: Effect.suspend(() => {
          const { startup } = state.current;
          return startup ? Effect.ignore(Fiber.join(startup)) : Effect.void;
        }),

        // A slow or hanging server must not hold up the prompt; other servers are waited for when a
        // script or search needs them.
        waitForDirectServers: Effect.suspend(() => {
          const current = state.current;
          if (current.hasWaitedForStartup) return Effect.succeed(true);
          current.hasWaitedForStartup = true;
          const ready = current.servers.flatMap((server) =>
            isEnabled(server) && hasDirectTools(server.entry) && server.ready ? [server.ready] : [],
          );
          if (ready.length === 0) return Effect.succeed(true);
          return Effect.forEach(ready, Fiber.await, { discard: true }).pipe(
            Effect.timeoutOption(settings.startupWaitMs),
            Effect.map(Option.isSome),
          );
        }),

        // A tool that reaches other tools (`reachesTools`) waits for the servers it may reach, so their
        // tools are registered before it runs: a codemode script for the servers it names, or for every
        // server when it searches or enumerates tools, and tool_search for every server. From pi 1.10.0,
        // codemode reaches nothing here; its scripts wait for pending namespaces (tool-sync.ts) instead. The resource
        // tools reach every server, so they wait for all of them. Direct MCP calls wait only for their
        // own server, including a reconnect still closing its old transport.
        waitForCall: (call, signal) =>
          Effect.gen(function* () {
            // Readiness can be pending while the display state is still connected: reconnect first
            // closes the old transport, then opens a new one. Finished attempts return immediately.
            const readyServers = state.current.servers.filter((server) => isEnabled(server) && server.ready);
            if (readyServers.length === 0) return;
            const reach = call.reach();
            let waiting: ServerRecord[];
            if (reach !== undefined) {
              waiting = readyServers.filter((server) => reachesServer(reach, server.entry.name));
            } else if (MCP_RESOURCE_TOOLS.has(call.toolName)) {
              waiting = readyServers;
            } else {
              const owner = yield* registry.serverOf(call.toolName);
              waiting = readyServers.filter((server) => server.entry.name === owner);
            }
            yield* attempts.waitFor(waiting, signal);
          }),

        reconnect: (server) => attempts.reconnect(recordOf(server)),

        setEnabled: (server, shouldEnable, isProjectOverride = false) =>
          Effect.gen(function* () {
            const record = recordOf(server);
            const failed = yield* saveConfig(record, { enabled: shouldEnable }, isProjectOverride);
            if (failed) return failed;
            if (shouldEnable) yield* attempts.enable(record);
            else yield* attempts.disable(record);
            return undefined;
          }),

        setExposure: (server, exposure) =>
          Effect.gen(function* () {
            const record = recordOf(server);
            const failed = yield* saveConfig(record, { exposure });
            if (failed) return failed;
            yield* tools.applyExposure(record);
            state.emitChange();
            return undefined;
          }),

        signIn: (server, prompt, cancel) => signIns.signIn(server, prompt, cancel),
        signOut: (server) => signIns.signOut(server),
        reconnectSignedIn: signIns.reconnectSignedIn,

        runInBackground: (server, operation, onDone) => attempts.runInBackground(recordOf(server), operation, onDone),
      } satisfies ServersShape;
    }),
  );
