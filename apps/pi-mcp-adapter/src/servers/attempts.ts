/**
 * Connection attempts of the current session's servers: opening a server's connection in the
 * background, waiting for it, reconnecting, and closing it. Each attempt has an identity, so work of
 * an attempt that a disable, a replacement, or the session's end invalidated drops its results.
 */

import { Cause, Effect, Exit, Fiber, FiberSet } from "effect";
import { errorMessage, fromPromise, whenAborted } from "../shared/effects.ts";
import type { ClientLoaderShape } from "./loader.ts";
import { isEnabled } from "./server.ts";
import type { ServerRecord, SessionState } from "./session.ts";
import type { SignIns } from "./sign-ins.ts";
import type { ToolSync } from "./tool-sync.ts";

export interface ConnectionAttempts {
  /**
   * Connect the server in the background. `server.ready` completes when it connected or failed;
   * failures show in its state. It starts after `after`, unless disabled, replaced, or shut down
   * meanwhile. The returned fiber fails when the MCP client cannot be loaded.
   */
  readonly start: (
    server: ServerRecord,
    after?: Effect.Effect<unknown, unknown>,
  ) => Effect.Effect<Fiber.Fiber<void, unknown>>;
  readonly close: (servers: readonly ServerRecord[]) => Effect.Effect<void>;
  /** Wait for the latest connection attempts, including ones started while waiting, or an abort. */
  readonly waitFor: (servers: readonly ServerRecord[], signal: AbortSignal | undefined) => Effect.Effect<void>;
  /** Returns an error message when reconnecting failed. */
  readonly reconnect: (server: ServerRecord) => Effect.Effect<string | undefined>;
  /** Connect a server that was enabled, once its previous connection closed. Fails when the MCP client cannot be loaded. */
  readonly enable: (server: ServerRecord) => Effect.Effect<void, unknown>;
  /** Close the connection of a server that was disabled and hide its tools. */
  readonly disable: (server: ServerRecord) => Effect.Effect<void>;
  /**
   * Run `operation` on `server` in the background. `onDone` gets its result unless the session ended,
   * the server was removed, or another attempt to connect it started meanwhile.
   */
  readonly runInBackground: (
    server: ServerRecord,
    operation: Effect.Effect<string | undefined, unknown>,
    onDone: (message: string | undefined) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

export function createConnectionAttempts(options: {
  state: SessionState;
  loader: ClientLoaderShape;
  tools: Pick<ToolSync, "registerTools" | "hideTools" | "whilePending">;
  signIns: Pick<SignIns, "observe" | "forget">;
  /** The servers service's background work, which shutdown waits for. */
  fibers: FiberSet.FiberSet<unknown, unknown>;
  /** Runs work the MCP client starts from its callbacks in `fibers`. */
  fork: (work: Effect.Effect<void>) => void;
}): ConnectionAttempts {
  const { state, loader, tools, signIns, fibers, fork } = options;

  /** Create the server's connection, loading the MCP client on first use. */
  const createConnection = (server: ServerRecord, isCurrent: () => boolean) =>
    Effect.gen(function* () {
      const client = yield* loader.load;
      if (!isCurrent()) return undefined;
      const connection = new client.module.McpServerConnection({
        entry: server.entry,
        cwd: state.current.cwd,
        createTransport: client.createTransport,
        credentials: client.credentials,
        providerToken: (provider) =>
          fromPromise(async () => state.current.modelRegistry?.getApiKeyForProvider(provider)),
        log: client.log,
        fork,
        onTools: (connection) => (isCurrent() ? tools.registerTools(connection) : Effect.void),
        onChange: (connection) =>
          Effect.sync(() => {
            if (!isCurrent()) {
              signIns.forget(connection);
              return;
            }
            signIns.observe(connection, client.credentials);
            state.emitChange();
          }),
      });
      server.connection = connection;
      state.emitChange();
      return connection;
    });

  const start = (server: ServerRecord, after: Effect.Effect<unknown, unknown> = Effect.void) =>
    Effect.suspend(() => {
      const { signal } = state.current.lifetime;
      const attempt = Symbol();
      server.attempt = attempt;
      const isCurrent = () =>
        !signal.aborted && server.attempt === attempt && isEnabled(server) && state.includes(server);
      const connect = Effect.gen(function* () {
        yield* after;
        if (!isCurrent()) return;
        const connection = yield* createConnection(server, isCurrent);
        if (!connection || !isCurrent()) return;
        yield* Effect.ignore(connection.getClient());
      });
      return Effect.flatMap(tools.whilePending(server, connect, false), (pending) =>
        Effect.tap(FiberSet.run(fibers, pending), (fiber) =>
          Effect.sync(() => {
            server.ready = fiber;
          }),
        ),
      );
    });

  return {
    start,

    close: (servers) =>
      Effect.forEach(servers, (server) => (server.connection ? server.connection.close() : Effect.void), {
        concurrency: "unbounded",
        discard: true,
      }),

    waitFor: (waiting, signal) =>
      Effect.gen(function* () {
        for (;;) {
          const attempts = waiting.flatMap((server) =>
            isEnabled(server) && state.includes(server) && server.ready ? [{ server, ready: server.ready }] : [],
          );
          if (attempts.length === 0 || signal?.aborted) return;
          yield* Effect.raceFirst(
            Effect.forEach(attempts, (attempt) => Fiber.await(attempt.ready), { discard: true }),
            whenAborted(signal),
          );
          const isSettled = attempts.every(
            (attempt) =>
              !isEnabled(attempt.server) || !state.includes(attempt.server) || attempt.ready === attempt.server.ready,
          );
          if (signal?.aborted || isSettled) return;
        }
      }),

    reconnect: (server) =>
      Effect.gen(function* () {
        const connection = server.connection;
        if (!connection) return `MCP server "${server.entry.name}" is disabled.`;
        const previous = server.ready;
        const reconnecting = yield* FiberSet.run(
          fibers,
          yield* tools.whilePending(
            server,
            Effect.andThen(previous ? Fiber.await(previous) : Effect.void, connection.reconnect()),
            true,
          ),
        );
        server.ready = reconnecting;
        const exit = yield* Fiber.await(reconnecting);
        return Exit.isSuccess(exit) ? undefined : errorMessage(Cause.squash(exit.cause));
      }),

    enable: (server) =>
      Effect.gen(function* () {
        const closing = server.closing;
        yield* Fiber.join(yield* start(server, closing ? Fiber.await(closing) : Effect.void));
      }),

    disable: (server) =>
      Effect.gen(function* () {
        const connection = server.connection;
        const previous = server.ready;
        server.attempt = undefined;
        server.connection = undefined;
        if (connection) {
          // A reconnect may already have detached its old client while awaiting transport
          // shutdown. Closing the connection alone does not wait for that reconnect.
          server.closing = yield* FiberSet.run(
            fibers,
            Effect.andThen(connection.close(), previous ? Effect.asVoid(Fiber.await(previous)) : Effect.void),
          );
        }
        const closing = server.closing;
        yield* tools.hideTools(server.entry.name);
        state.emitChange();
        if (closing) {
          yield* Effect.ensuring(
            Fiber.await(closing),
            Effect.sync(() => {
              if (server.closing === closing) server.closing = undefined;
            }),
          );
        }
      }),

    runInBackground: (server, operation, onDone) =>
      Effect.gen(function* () {
        const { signal } = state.current.lifetime;
        const running = yield* FiberSet.run(fibers, operation);
        // Read once the operation started, since enabling or disabling starts a new attempt.
        const attempt = server.attempt;
        yield* FiberSet.run(
          fibers,
          Effect.gen(function* () {
            const exit = yield* Fiber.await(running);
            const message = Exit.isSuccess(exit) ? exit.value : errorMessage(Cause.squash(exit.cause));
            if (signal.aborted || server.attempt !== attempt || !state.includes(server)) return;
            yield* onDone(message);
          }),
        );
      }),
  };
}
