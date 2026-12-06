/**
 * The current session of the servers service and the listeners that hear when it changes. The
 * service replaces the session and changes its server list; the parts it works with read the session
 * here and report their changes through `emitChange`.
 */

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Fiber } from "effect";
import type { McpServerEntry } from "../config/schema.ts";
import type { McpServerConnection } from "./connection.ts";
import type { McpServer } from "./server.ts";

/**
 * A server with what the servers service tracks of its connection. The service sets `entry` and
 * `registeredConfig`; the connection attempts (attempts.ts) set the other fields.
 */
export interface ServerRecord {
  entry: McpServerEntry;
  connection?: McpServerConnection;
  /** For servers extensions registered: the config as registered, to detect re-registrations. */
  registeredConfig?: string;
  /** Identifies the current connection attempt; disabling or replacing it invalidates earlier work. */
  attempt?: symbol;
  /** Completes when the connection started for the server connected or failed. */
  ready?: Fiber.Fiber<void, unknown>;
  /** Closing of a detached connection; a replacement waits for it before opening a transport. */
  closing?: Fiber.Fiber<void>;
}

/** Every `McpServer` other features have is a record the servers service created. */
export function recordOf(server: McpServer): ServerRecord {
  return server as ServerRecord;
}

export interface Session {
  /** Aborted when the session ends. Work captures it when it starts and drops late results once it aborted. */
  readonly lifetime: AbortController;
  /** Working directory of the session, for stdio servers. */
  readonly cwd: string;
  readonly modelRegistry: ModelRegistry | undefined;
  /** Servers from `mcp.json`, which take precedence over registered servers of the same name. */
  readonly configuredEntries: readonly McpServerEntry[];
  readonly configErrors: readonly string[];
  /** The trusted project's `mcp.json`, where `/mcp` saves project overrides of global servers. */
  readonly projectConfig: string | undefined;
  readonly autoEnableCodemode: boolean;
  /** The top-level `maxOutputBytes` of `mcp.json`, for servers without their own. */
  readonly maxOutputBytes: number | undefined;
  /** Registered servers whose config is invalid, reported with the config errors. */
  registrationErrors: readonly string[];
  overridden: readonly string[];
  servers: ServerRecord[];
  /** Whether a prompt already waited for the startup connections. */
  hasWaitedForStartup: boolean;
  /** Connecting the enabled servers at startup. */
  startup?: Fiber.Fiber<void>;
}

/** Before the first session starts; registrations made meanwhile are read when it does. */
function endedSession(): Session {
  const lifetime = new AbortController();
  lifetime.abort();
  return {
    lifetime,
    cwd: process.cwd(),
    modelRegistry: undefined,
    configuredEntries: [],
    configErrors: [],
    projectConfig: undefined,
    autoEnableCodemode: true,
    maxOutputBytes: undefined,
    registrationErrors: [],
    overridden: [],
    servers: [],
    hasWaitedForStartup: false,
  };
}

export interface SessionState {
  /** The session that opened last, or an ended one before the first. */
  readonly current: Session;
  /** Make `next` the current session. */
  readonly open: (next: Session) => void;
  /** The current session's server of that name. */
  readonly find: (name: string) => ServerRecord | undefined;
  /** Whether the server is in the current session's list. */
  readonly includes: (server: ServerRecord) => boolean;
  /** Call `listener` on every change. Returns the unsubscribe function. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Tell the listeners that a server, its connection, or the list changed. */
  readonly emitChange: () => void;
}

export function createSessionState(): SessionState {
  let session = endedSession();
  const listeners = new Set<() => void>();
  return {
    get current() {
      return session;
    },
    open: (next) => {
      session = next;
    },
    find: (name) => session.servers.find((server) => server.entry.name === name),
    includes: (server) => session.servers.includes(server),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitChange: () => {
      for (const listener of listeners) listener();
    },
  };
}
