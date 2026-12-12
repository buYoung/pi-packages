/**
 * The tools of the current session's servers in the tool registry: what each connection offers, the
 * resource tools that reach every server with resources, and the output limit of their results. A
 * registered tool finds its server's connection when it is called.
 */

import { Data, Effect } from "effect";
import { getMcpToolExposure } from "../config/schema.ts";
import type { ToolTarget } from "../tools/definition.ts";
import type { ToolRegistryShape } from "../tools/registry.ts";
import type { McpServerConnection } from "./connection.ts";
import { exposureOf, hasIndirectTools, isEnabled, type McpServer } from "./server.ts";
import type { ServerRecord, SessionState } from "./session.ts";

/** A call to a tool whose server is disabled or still starting, or that the server no longer offers. */
export class ToolUnavailable extends Data.TaggedError("ToolUnavailable")<{ readonly message: string }> {}

export interface ToolSync {
  /** Register the tools the connection offers, with its server's current config, and update the resource tools. */
  readonly registerTools: (connection: McpServerConnection) => Effect.Effect<void>;
  /** Make the server's tools unreachable and update the resource tools. */
  readonly hideTools: (name: string) => Effect.Effect<void>;
  /**
   * Apply a changed exposure of the server: register its tools again and remove those no longer
   * `direct` from the tools declared to the model.
   */
  readonly applyExposure: (server: ServerRecord) => Effect.Effect<void>;
  /**
   * Returns `connect`, an attempt to connect the server, with the server's namespace pending until it
   * ends, when some of its tools are reached through codemode or tool_search: a codemode script that
   * calls them meanwhile waits for them. A reconnect is pending only while the server has no tools
   * registered, as after a failure. The namespace fails with why the tools will not come.
   */
  readonly whilePending: <A, E, R>(
    server: McpServer,
    connect: Effect.Effect<A, E, R>,
    isReconnect: boolean,
  ) => Effect.Effect<Effect.Effect<A, E, R>>;
}

export function createToolSync(registry: ToolRegistryShape, state: SessionState): ToolSync {
  /**
   * Configured `maxOutputBytes` of a server's results: its own, else the top-level one. Results about
   * every server (`name` undefined) use the top-level one.
   */
  const serverMaxOutputBytes = (name: string | undefined) =>
    (name === undefined ? undefined : state.find(name)?.entry.config.maxOutputBytes) ?? state.current.maxOutputBytes;
  /** Enabled servers with resources whose exposure is not `hidden`, which the resource tools reach. */
  const serversWithResources = () =>
    state.current.servers.filter(
      (server) => server.connection?.hasResources && isEnabled(server) && exposureOf(server.entry) !== "hidden",
    );
  const resourceServers = () =>
    serversWithResources().flatMap((server) => (server.connection ? [server.connection] : []));

  const syncResourceTools = Effect.suspend(() =>
    registry.syncResourceTools({
      exposures: new Set(serversWithResources().map((server) => exposureOf(server.entry))),
      servers: resourceServers,
      maxOutputBytes: serverMaxOutputBytes,
    }),
  );

  const toolTarget = (name: string): ToolTarget => ({
    // A prepared call can outlive the connection that registered the tool while the readiness hook
    // waits for a disable and re-enable, so the connection is resolved when the call runs.
    caller: (tool) =>
      Effect.suspend(() => {
        const current = state.find(name);
        if (!current || !isEnabled(current)) {
          return Effect.fail(new ToolUnavailable({ message: `MCP server "${name}" is disabled.` }));
        }
        const connection = current.connection;
        if (!connection) {
          return Effect.fail(new ToolUnavailable({ message: `MCP server "${name}" is still starting.` }));
        }
        if (
          getMcpToolExposure(current.entry.config, tool) === "hidden" ||
          (connection.state === "connected" && !connection.tools.some((offered) => offered.name === tool))
        ) {
          return Effect.fail(new ToolUnavailable({ message: `MCP tool "${name}/${tool}" is no longer available.` }));
        }
        return Effect.succeed(connection);
      }),
    hasReadableResources: () => resourceServers().some((connection) => connection.name === name),
    maxOutputBytes: () => serverMaxOutputBytes(name),
  });

  const registerTools = (connection: McpServerConnection) =>
    Effect.suspend(() => {
      const name = connection.entry.name;
      const entry = state.find(name)?.entry ?? connection.entry;
      return Effect.andThen(
        registry.registerServerTools({
          server: name,
          config: entry.config,
          tools: connection.tools,
          instructions: connection.instructions,
          timeoutMs: connection.timeoutMs,
          target: toolTarget(name),
        }),
        syncResourceTools,
      );
    });

  return {
    registerTools,
    hideTools: (name) => Effect.andThen(registry.hideServerTools(name), syncResourceTools),
    applyExposure: (server) =>
      Effect.gen(function* () {
        if (server.connection?.state === "connected") yield* registerTools(server.connection);
        yield* syncResourceTools;
        // Tools no longer exposed directly leave the declared set; direct tools are activated on registration.
        yield* registry.deactivateIndirectTools(server.entry.name);
      }),
    whilePending: (server, connect, isReconnect) =>
      Effect.gen(function* () {
        if (!hasIndirectTools(server.entry)) return connect;
        const { promise: ended, resolve } = Promise.withResolvers<void>();
        const ready = ended.then(() => {
          const connection = server.connection;
          if (connection?.state === "failed") {
            throw new Error((connection.error ?? "unknown error").split("\n", 1)[0]);
          }
          if (connection?.state === "needs-auth") {
            throw new Error(`it needs a sign-in (/mcp login ${server.entry.name})`);
          }
        });
        // Pi reads the failure; without the declaration nothing does.
        ready.catch(() => undefined);
        yield* registry.declarePending({
          server: server.entry.name,
          config: server.entry.config,
          ready,
          isOnlyWithoutTools: isReconnect,
        });
        return Effect.ensuring(
          connect,
          Effect.sync(() => resolve()),
        );
      }),
  };
}
