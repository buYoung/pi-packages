import type { SessionAccountBinding } from "../accounts/session.ts";

/**
 * Pi keeps one `streamSimple` per provider ID in a model runtime, and the extension instance that registered it last
 * receives every call. Sessions that share a model runtime, such as in-process subagents, each load their own instance
 * with its own account binding. A process-wide table lists the binding of every live instance, so a call uses the binding
 * of the session that made it. The table sits on `globalThis` under a versioned key because Pi may load each instance with
 * its own copy of this module. It holds bindings weakly; an instance removes its own at `session_shutdown`.
 */
const BINDINGS_KEY = Symbol.for("@buyong/pi-ollama-cloud/session-bindings/v1");

interface BindingTable {
  readonly bindings: Set<WeakRef<SessionAccountBinding>>;
}

function bindingTable(): BindingTable {
  const host = globalThis as { [BINDINGS_KEY]?: BindingTable };
  host[BINDINGS_KEY] ??= { bindings: new Set() };
  return host[BINDINGS_KEY];
}

export interface SessionBindingRoutes {
  /** The binding of the session with this ID; a call of no listed session uses this instance's own binding. */
  bindingFor(sessionId: string | undefined): SessionAccountBinding;
  /** Removes this instance's binding from the table. */
  detach(): void;
}

export function routeSessionBindings(own: SessionAccountBinding): SessionBindingRoutes {
  const table = bindingTable();
  const reference = new WeakRef(own);
  table.bindings.add(reference);
  return {
    bindingFor(sessionId) {
      if (sessionId === undefined || own.sessionId === sessionId) return own;
      for (const entry of table.bindings) {
        const binding = entry.deref();
        if (!binding) table.bindings.delete(entry);
        else if (binding.sessionId === sessionId) return binding;
      }
      return own;
    },
    detach() {
      table.bindings.delete(reference);
    },
  };
}
