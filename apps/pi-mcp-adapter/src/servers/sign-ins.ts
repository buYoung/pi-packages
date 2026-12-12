/**
 * OAuth sign-ins of the current session's servers: signing in and out from `/mcp`, and noticing
 * sign-ins done elsewhere, such as `pi mcp login` in another process, by watching the stored tokens
 * of servers that wait for one.
 */

import { Cause, Effect, Exit, Fiber, FiberSet } from "effect";
import type { McpSignInPrompt } from "../auth/sign-in.ts";
import type { McpOAuthCredentialStore } from "../auth/store.ts";
import { errorMessage, fromSync } from "../shared/effects.ts";
import type { McpServerConnection } from "./connection.ts";
import type { ClientLoaderShape } from "./loader.ts";
import type { McpServer } from "./server.ts";
import type { SessionState } from "./session.ts";
import type { ToolSync } from "./tool-sync.ts";

export interface SignIns {
  /**
   * Follow a change of the connection's state: remember its stored tokens when it starts to need a
   * sign-in, and forget them once it no longer does.
   */
  readonly observe: (connection: McpServerConnection, credentials: McpOAuthCredentialStore) => void;
  /** Stop watching a connection that is no longer current. */
  readonly forget: (connection: McpServerConnection) => void;
  /** Sign in, then reconnect. Returns an error message on failure. `cancel` or the session's end stops it. */
  readonly signIn: (
    server: McpServer,
    prompt: McpSignInPrompt,
    cancel: AbortSignal | undefined,
  ) => Effect.Effect<string | undefined, unknown>;
  /** Remove the stored credentials and disconnect. Returns whether credentials were stored. */
  readonly signOut: (server: McpServer) => Effect.Effect<boolean, unknown>;
  /** Reconnect the servers whose stored tokens changed while they waited. Returns whether any did. */
  readonly reconnectSignedIn: Effect.Effect<boolean>;
}

export function createSignIns(options: {
  loader: ClientLoaderShape;
  state: SessionState;
  tools: Pick<ToolSync, "whilePending">;
  /** The servers service's background work, which shutdown waits for. */
  fibers: FiberSet.FiberSet<unknown, unknown>;
}): SignIns {
  const { loader, state, tools, fibers } = options;
  /**
   * Stored tokens of servers waiting for a sign-in, as they were when the sign-in was needed, with
   * the store they are read from. `pi mcp login` in another process (for example run by the agent)
   * changes them.
   */
  const tokensAtSignIn = new Map<McpServerConnection, { tokens: string; credentials: McpOAuthCredentialStore }>();

  const storedTokens = (connection: McpServerConnection, credentials: McpOAuthCredentialStore): string => {
    const url = connection.oauthUrl;
    return url ? JSON.stringify(credentials.tokens(connection.name, url) ?? null) : "null";
  };

  return {
    observe: (connection, credentials) => {
      if (connection.state !== "needs-auth") tokensAtSignIn.delete(connection);
      else if (!tokensAtSignIn.has(connection)) {
        tokensAtSignIn.set(connection, { tokens: storedTokens(connection, credentials), credentials });
      }
    },

    forget: (connection) => {
      tokensAtSignIn.delete(connection);
    },

    signIn: (server, prompt, cancel) =>
      Effect.gen(function* () {
        const connection = server.connection;
        const url = connection?.oauthUrl;
        if (!connection || !url) return `MCP server "${server.entry.name}" does not use OAuth.`;
        const client = yield* loader.load;
        const lifetime = state.current.lifetime.signal;
        const signal = cancel ? AbortSignal.any([lifetime, cancel]) : lifetime;
        const signingIn = Effect.flatMap(
          fromSync(() => connection.oauthSettings()),
          (oauthSettings) =>
            client.module.signInMcpServer({
              serverUrl: url,
              store: client.credentials.forServer(server.entry.name, url),
              settings: oauthSettings,
              challenge: connection.challenge,
              prompt,
              signal,
            }),
        );
        // Shutdown waits for the sign-in to stop.
        const exit = yield* Fiber.await(yield* FiberSet.run(fibers, signingIn));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          if (error instanceof client.module.SignInCancelled) return "Sign-in cancelled.";
          return `Sign-in failed: ${errorMessage(error)}`;
        }
        // The challenge that asked for this sign-in (for example for more scope) is answered.
        connection.clearChallenge();
        const reconnected = yield* Effect.result(yield* tools.whilePending(server, connection.reconnect(), true));
        return reconnected._tag === "Success" ? undefined : `Signed in, but ${reconnected.failure.message}`;
      }),

    signOut: (server) =>
      Effect.gen(function* () {
        const connection = server.connection;
        const url = connection?.oauthUrl;
        if (!connection || !url) return false;
        const { credentials } = yield* loader.load;
        const isRemoved = yield* fromSync(() => credentials.remove(server.entry.name, url));
        yield* connection.signOut();
        return isRemoved;
      }),

    reconnectSignedIn: Effect.gen(function* () {
      const signedIn = [...tokensAtSignIn].filter(
        ([connection, { tokens, credentials }]) => storedTokens(connection, credentials) !== tokens,
      );
      if (signedIn.length === 0) return false;
      for (const [connection] of signedIn) tokensAtSignIn.delete(connection);
      yield* Effect.forEach(
        signedIn,
        ([connection]) =>
          Effect.gen(function* () {
            const server = state.find(connection.name);
            const reconnect = connection.reconnect();
            yield* Effect.ignore(server ? yield* tools.whilePending(server, reconnect, true) : reconnect);
          }),
        { concurrency: "unbounded", discard: true },
      );
      return true;
    }),
  };
}
