// Pi session id -> cwd. In the pi CLI process.cwd() is the session's cwd, but a
// host serving many sessions from one process (pi-web) has a single process cwd,
// so Claude Code would run in, and load project instructions from, the host's
// directory. Kept on globalThis because every module instance's session_start
// only sees its own session while the first instance's streamSimple serves all.
const SESSION_CWDS_KEY = Symbol.for("claude-bridge:sessionCwds");
const SUMMARY_SESSIONS_KEY = Symbol.for("claude-bridge:summarySessions");
const NESTED_SESSION_CWDS_KEY = Symbol.for("claude-bridge:nestedSessionCwds");

/** Event bus channel on which an extension running its own model conversations under their own
 *  session IDs (Hive workers) announces `{ sessionId, cwd }` for each. No pi session starts under
 *  such an ID, so without it Claude Code would run that conversation in the process cwd. */
export const SESSION_CWD_CHANNEL = "claude-bridge:session-cwd";

function summarySessions(): WeakMap<AbortSignal, string> {
	const g = globalThis as Record<symbol, unknown>;
	return (g[SUMMARY_SESSIONS_KEY] ??= new WeakMap<AbortSignal, string>()) as WeakMap<AbortSignal, string>;
}

// Pi forwards the operation's signal from the before hook to every summary call.
export function rememberSummarySession(signal: AbortSignal, sessionId: string): void {
	summarySessions().set(signal, sessionId);
}

export function summarySessionFor(signal: AbortSignal | undefined): string | undefined {
	return signal ? summarySessions().get(signal) : undefined;
}

function sessionCwds(): Map<string, string> {
	const g = globalThis as Record<symbol, unknown>;
	return (g[SESSION_CWDS_KEY] ??= new Map<string, string>()) as Map<string, string>;
}

function nestedSessionCwds(): Map<string, string> {
	const g = globalThis as Record<symbol, unknown>;
	return (g[NESTED_SESSION_CWDS_KEY] ??= new Map<string, string>()) as Map<string, string>;
}

/** A nested conversation's cwd. It does not register the ID as a pi session. */
export function rememberNestedSessionCwd(sessionId: string, cwd: string): void {
	nestedSessionCwds().set(sessionId, cwd);
}

/** Whether an extension announced this conversation as its own. A registered pi session wins, as it does for the cwd. */
export function isNestedSession(sessionId: string | null): boolean {
	return sessionId !== null && nestedSessionCwds().has(sessionId) && !sessionCwds().has(sessionId);
}

export function forgetNestedSessionCwd(sessionId: string): void {
	nestedSessionCwds().delete(sessionId);
}

// Pi session id -> whether that session still runs. Kept apart from the cwd map, whose
// shape other bridge versions in the process share.
const SESSION_LIVENESS_KEY = Symbol.for("claude-bridge:sessionLiveness");

function sessionLiveness(): Map<string, () => boolean> {
	const g = globalThis as Record<symbol, unknown>;
	return (g[SESSION_LIVENESS_KEY] ??= new Map<string, () => boolean>()) as Map<string, () => boolean>;
}

/** Pi invalidates a session's extension context when it disposes the session, including an
 *  in-process child that never emits `session_shutdown`; reading a stale context throws. */
export function contextLiveness(ctx: { readonly cwd: string }): () => boolean {
	return () => {
		try {
			return typeof ctx.cwd === "string";
		} catch {
			return false;
		}
	};
}

export function rememberSessionCwd(sessionId: string, cwd: string, isRunning?: () => boolean): void {
	sessionCwds().set(sessionId, cwd);
	if (isRunning) sessionLiveness().set(sessionId, isRunning);
	else sessionLiveness().delete(sessionId);
}

export function forgetSessionCwd(sessionId: string): void {
	sessionCwds().delete(sessionId);
	sessionLiveness().delete(sessionId);
}

/** Forgets every registered session that was disposed without `session_shutdown`. */
export function forgetEndedSessions(): void {
	for (const [sessionId, isRunning] of sessionLiveness()) if (!isRunning()) forgetSessionCwd(sessionId);
}

/** Whether a pi session with this ID runs in this process. Its end, by `session_shutdown` or by
 *  disposal, releases its query state and mirror. */
export function isSessionRegistered(sessionId: string): boolean {
	if (!sessionCwds().has(sessionId)) return false;
	if (sessionLiveness().get(sessionId)?.() === false) {
		forgetSessionCwd(sessionId);
		return false;
	}
	return true;
}

export function sessionCwdFor(sessionId: string | null | undefined, fallbackSessionId?: string): string {
	// An explicit registered session wins. Native summaries can use a temporary
	// routing id instead; their operation signal identifies the owning session.
	return (sessionId ? sessionCwds().get(sessionId) ?? nestedSessionCwds().get(sessionId) : undefined)
		?? (fallbackSessionId ? sessionCwds().get(fallbackSessionId) : undefined)
		?? process.cwd();
}
