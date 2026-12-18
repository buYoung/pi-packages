/**
 * Tests for the QueryContext class and the per-session query registry.
 * Exercises turn-state reset, session-keyed top-level state and its release
 * using the real modules — no API calls, no extension activation.
 */
import { describe, expect, it } from "vitest";
import { QueryContext } from "../src/features/query/state.js";
import { createQueryRegistry } from "../src/features/query/registry.js";
import { createInstanceRegistry } from "../src/adapters/pi/instance-registry.js";
import { forgetSessionCwd, isSessionRegistered, rememberSessionCwd, SESSION_CWD_CHANNEL, sessionCwdFor } from "../src/adapters/pi/session-cwd.js";
import { createBridgeHarness } from "../tools/verify/bridge-runtime.js";
import { registerBridge } from "../tools/verify/bridge-runtime.js";

const fakeModel = { api: "anthropic", provider: "anthropic", id: "test-model" };
const debug = () => {};
const registryServices = { diagnostics: { debug }, get instances() { return createInstanceRegistry(); } };

/** A top-level context with a query in flight, as startProviderQuery leaves it. */
function startQuery(registry, piSessionId) {
	const c = registry.sessionQueryContextFor(piSessionId);
	c.activeQuery = {};
	c.piSessionId = piSessionId;
	registry.activeQueryContexts.add(c);
	return c;
}

function parkHandler(c, id) {
	const replies = [];
	c.pendingToolCalls.set(id, { toolName: "read", resolve: (reply) => replies.push(reply) });
	return replies;
}

describe("QueryContext class", () => {
	it("turnBlocks throws before resetTurnState", () => {
		expect(() => new QueryContext().turnBlocks).toThrow(/turnBlocks accessed before resetTurnState/);
	});

	it("turnBlocks reflects turnOutput.content after resetTurnState", () => {
		const c = new QueryContext();
		c.resetTurnState(fakeModel);
		expect(Array.isArray(c.turnBlocks)).toBeTruthy();
		expect(c.turnBlocks.length).toBe(0);

		c.turnBlocks.push({ type: "text", text: "hello" });
		expect(c.turnOutput.content.length).toBe(1);
		expect(c.turnOutput.content[0].text).toBe("hello");
		// Same array reference
		expect(c.turnBlocks).toBe(c.turnOutput.content);
	});

	it("resetTurnState preserves turnToolCallIds", () => {
		const c = new QueryContext();
		c.turnToolCallIds = ["id1", "id2"];
		c.resetTurnState(fakeModel);

		expect(c.turnToolCallIds).toStrictEqual(["id1", "id2"]);
	});
});

function registeredRuntime() {
	const runtime = createBridgeHarness();
	const handlers = new Map();
	registerBridge({
		registerProvider() {},
		events: { on: () => () => {}, emit() {} },
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	}, runtime);
	return {
		runtime,
		shutdown(sessionId) {
			for (const handler of handlers.get("session_shutdown") ?? []) {
				handler({ type: "session_shutdown" }, { sessionManager: { getSessionId: () => sessionId } });
			}
		},
		cleanup() { runtime.withdrawRebuildHook(); runtime.withdrawReleaseHook(); },
	};
}

function expectHooks(runtime, enlisted) {
	expect(globalThis[Symbol.for("claude-bridge:markRebuildHooks")].has(runtime.markRebuildForSession)).toBe(enlisted);
	expect(globalThis[Symbol.for("claude-bridge:releaseSessionQueriesHooks")].has(runtime.releaseSessionQueryContext)).toBe(enlisted);
}

function heldTurn(runtime, sessionId, fail = false) {
	const gate = Promise.withResolvers();
	const closed = Promise.withResolvers();
	runtime.setQuery(() => Object.assign((async function* () {
		await gate.promise;
		if (fail) throw new Error("fixture transport error");
		yield { type: "result", subtype: "success", is_error: false, result: "answer" };
	})(), { interrupt: async () => {}, close: () => closed.resolve() }));
	const stream = runtime.streamClaudeAgentSdk(runtime.MODELS[0], {
		messages: [{ role: "user", content: "fixture", timestamp: 0 }],
	}, { sessionId });
	return {
		async finish() {
			gate.resolve();
			const output = await stream.result();
			await closed.promise;
			return output;
		},
	};
}

describe("query registry hooks after runner shutdown", () => {
	it("withdraws an idle instance and re-enlists it on the next stream entry", async () => {
		const instance = registeredRuntime();
		let turn;
		try {
			instance.shutdown("owner");
			expectHooks(instance.runtime, false);
			turn = heldTurn(instance.runtime, "later-session");
			expectHooks(instance.runtime, true);
			instance.runtime.sponsorReleaseSessionQueries("later-session");
			expectHooks(instance.runtime, true);
			await turn.finish();
			expectHooks(instance.runtime, false);
		} finally { await turn?.finish(); instance.cleanup(); }
	});

	it.each([false, true])("withdraws after the final in-flight query settles, failure=%s", async fail => {
		const instance = registeredRuntime();
		const turn = heldTurn(instance.runtime, "owner", fail);
		try {
			instance.shutdown("owner");
			expect(instance.runtime.sessionQueryContexts.size).toBe(0);
			expectHooks(instance.runtime, true);
			expect((await turn.finish()).stopReason).toBe(fail ? "error" : "stop");
			expect(instance.runtime.activeQueryContexts.size).toBe(0);
			expectHooks(instance.runtime, false);
		} finally { await turn.finish(); instance.cleanup(); }
	});

	it("waits for another session's idle context to be released after query completion", async () => {
		const instance = registeredRuntime();
		// A child Pi session that started in this process, so only its own shutdown releases it.
		rememberSessionCwd("child", process.cwd());
		const turn = heldTurn(instance.runtime, "child");
		try {
			instance.shutdown("owner");
			await turn.finish();
			expectHooks(instance.runtime, true);
			instance.runtime.sponsorReleaseSessionQueries("child");
			expectHooks(instance.runtime, false);
		} finally { await turn.finish(); instance.cleanup(); forgetSessionCwd("child"); }
	});

	it("waits for the final reentrant query after the top-level query has settled", async () => {
		const instance = registeredRuntime();
		const first = heldTurn(instance.runtime, "owner");
		const reentrant = heldTurn(instance.runtime, "owner");
		try {
			expect(instance.runtime.activeQueryContexts.size).toBe(2);
			instance.shutdown("owner");
			await first.finish();
			expectHooks(instance.runtime, true);
			await reentrant.finish();
			expectHooks(instance.runtime, false);
		} finally { await first.finish(); await reentrant.finish(); instance.cleanup(); }
	});

	it("keeps hooks enlisted while a discarded query is replaced in the same stream call", async () => {
		const instance = registeredRuntime();
		const { runtime } = instance;
		const oldGate = Promise.withResolvers();
		const tools = [{ name: "read", description: "fixture", parameters: { type: "object", properties: { path: { type: "string" } } } }];
		runtime.setQuery(() => Object.assign((async function* () {
			yield { type: "assistant", message: { id: "parked", content: [
				{ type: "tool_use", id: "toolu_old", name: "mcp__custom-tools__read", input: { path: "a" } },
			] } };
			await oldGate.promise;
		})(), { interrupt: async () => {}, close: () => oldGate.resolve() }));
		const opening = runtime.streamClaudeAgentSdk(runtime.MODELS[0], {
			messages: [{ role: "user", content: "fixture", timestamp: 0 }], tools,
		}, { sessionId: "owner" });
		expect((await opening.result()).stopReason).toBe("toolUse");
		const parked = runtime.sessionQueryContextFor("owner");
		parked.historyStale = true;
		instance.shutdown("owner");
		const gate = Promise.withResolvers();
		const closed = Promise.withResolvers();
		runtime.setQuery(() => Object.assign((async function* () {
			await gate.promise;
			yield { type: "result", subtype: "success", is_error: false, result: "replacement" };
		})(), { interrupt: async () => {}, close: () => closed.resolve() }));
		let stream;
		try {
			stream = runtime.streamClaudeAgentSdk(runtime.MODELS[0], { messages: [
				{ role: "user", content: "fixture", timestamp: 0 },
				{ role: "assistant", content: [{ type: "toolCall", id: "toolu_old", name: "read", arguments: { path: "a" } }], timestamp: 1 },
				{ role: "toolResult", toolCallId: "toolu_old", content: [{ type: "text", text: "result" }], timestamp: 2 },
			] }, { sessionId: "owner" });
			expect(runtime.activeQueryContexts.has(parked)).toBe(false);
			expect(runtime.activeQueryContexts.size).toBe(1);
			expectHooks(runtime, true);
			runtime.sponsorReleaseSessionQueries("owner");
			gate.resolve();
			await stream.result();
			await closed.promise;
			expectHooks(runtime, false);
		} finally {
			gate.resolve();
			if (stream) { await stream.result(); await closed.promise; }
			instance.cleanup();
		}
	});

	it("does not withdraw a live runner when its last context is released", () => {
		const instance = registeredRuntime();
		try {
			instance.runtime.sessionQueryContextFor("child");
			instance.runtime.sponsorReleaseSessionQueries("child");
			expectHooks(instance.runtime, true);
		} finally { instance.cleanup(); }
	});
});

describe("per-session query state", () => {
	it("keeps one top-level context per pi session; calls without an id share (none)", () => {
		const registry = createQueryRegistry(registryServices);
		const a = registry.sessionQueryContextFor("pi-a");
		expect(registry.sessionQueryContextFor("pi-a")).toBe(a);
		expect(registry.sessionQueryContextFor("pi-b")).not.toBe(a);
		expect(registry.sessionQueryContextFor(null)).toBe(registry.sessionQueryContextFor(undefined));
		expect(registry.sessionQueryContextFor(null)).not.toBe(a);
		expect([...registry.sessionQueryContexts.keys()]).toStrictEqual(["pi-a", "pi-b", "(none)"]);
		expect(createQueryRegistry(registryServices).sessionQueryContextFor("pi-a"), "each runtime owns its own state").not.toBe(a);
	});

	it("judges reentrancy only from the calling session's top-level query", () => {
		const registry = createQueryRegistry(registryServices);
		expect(registry.isSessionQueryActive("pi-a")).toBe(false);
		expect(registry.sessionQueryContexts.size, "asking does not create state").toBe(0);
		startQuery(registry, "pi-a");
		expect(registry.isSessionQueryActive("pi-a")).toBe(true);
		expect(registry.isSessionQueryActive("pi-b"), "another session's live query does not make this one reentrant").toBe(false);
		expect(registry.isSessionQueryActive(null)).toBe(false);

		startQuery(registry, null);
		expect(registry.isSessionQueryActive(undefined), "unattributed calls judge within the (none) bucket").toBe(true);

		// A reentrant query lives outside the session map: it is in flight for its
		// session, but the session's top-level slot stays free.
		const reentrant = new QueryContext();
		reentrant.piSessionId = "pi-b";
		registry.activeQueryContexts.add(reentrant);
		expect(registry.isSessionQueryActive("pi-b")).toBe(false);
		expect(registry.hasQueryInFlightForSession("pi-b")).toBe(true);
		expect(registry.hasQueryInFlightForSession("pi-c")).toBe(false);
		expect(registry.hasQueryInFlightForSession(null)).toBe(true);
	});

	it("releases only the ending session and settles its idle leftovers, once", () => {
		const registry = createQueryRegistry(registryServices);
		const live = startQuery(registry, "pi-live");
		const liveReplies = parkHandler(live, "toolu_live");
		const ending = registry.sessionQueryContextFor("pi-ending");
		const endingReplies = parkHandler(ending, "toolu_ending");

		registry.releaseSessionQueryContext("pi-ending");
		expect(registry.sessionQueryContexts.has("pi-ending")).toBe(false);
		expect(endingReplies).toStrictEqual([{ content: [{ type: "text", text: "Session ended." }] }]);
		expect(ending.pendingToolCalls.size).toBe(0);
		expect(registry.sessionQueryContextFor("pi-live"), "another session keeps its state").toBe(live);
		expect(live.activeQuery !== null && live.pendingToolCalls.size === 1 && liveReplies.length === 0, "another session's running query is not ended").toBe(true);

		registry.releaseSessionQueryContext("pi-ending");
		expect(endingReplies.length, "a repeated release finds nothing to settle").toBe(1);
		const next = registry.sessionQueryContextFor("pi-ending");
		expect(next, "the session's next query starts on fresh state").not.toBe(ending);
		registry.activeQueryContexts.delete(ending);
		expect(registry.sessionQueryContextFor("pi-ending"), "the released context's cleanup cannot remove the new one").toBe(next);
	});

	it("leaves a query still in flight to its own run", () => {
		const registry = createQueryRegistry(registryServices);
		const running = startQuery(registry, "pi-running");
		const replies = parkHandler(running, "toolu_running");
		registry.releaseSessionQueryContext("pi-running");
		expect(registry.sessionQueryContexts.has("pi-running")).toBe(false);
		expect(registry.activeQueryContexts.has(running)).toBe(true);
		expect(replies.length, "its handlers settle when its own completion runs").toBe(0);
	});

	it("a release reaches the module instance that serves the session", () => {
		const serving = createQueryRegistry(registryServices);
		const notified = createQueryRegistry(registryServices);
		serving.sessionQueryContextFor("pi-child");
		const parent = serving.sessionQueryContextFor("pi-parent");
		notified.sponsorReleaseSessionQueries("pi-child");
		expect(serving.sessionQueryContexts.has("pi-child")).toBe(false);
		expect(serving.sessionQueryContextFor("pi-parent")).toBe(parent);
	});

	it("session_shutdown releases the ending session through production registration", () => {
		const handlers = new Map();
		const pi = {
			registerProvider() {}, appendEntry() {}, events: { on: () => () => {}, emit() {} },
			on(event, handler) { const all = handlers.get(event) ?? []; all.push(handler); handlers.set(event, all); },
		};
		// The instance whose handlers see the event is not the one serving the calls.
		const notified = createBridgeHarness();
		const serving = createBridgeHarness();
		registerBridge(pi, notified);
		const ending = serving.sessionQueryContextFor("pi-ending");
		const endingReplies = parkHandler(ending, "toolu_ending");
		const live = startQuery(serving, "pi-live");
		const shutdown = () => {
			for (const handler of handlers.get("session_shutdown") ?? []) handler({ type: "session_shutdown" }, { sessionManager: { getSessionId: () => "pi-ending" } });
		};
		try {
			shutdown();
			expect(serving.sessionQueryContexts.has("pi-ending")).toBe(false);
			expect(endingReplies.length).toBe(1);
			expect(serving.sessionQueryContextFor("pi-live")).toBe(live);
			expect(live.activeQuery !== null && serving.activeQueryContexts.has(live)).toBe(true);
			shutdown();
			expect(endingReplies.length, "a repeated shutdown is a no-op").toBe(1);
		} finally {
			serving.activeQueryContexts.delete(live);
		}
	});
});

describe("session transitions", () => {
	function registeredWithBus() {
		const handlers = new Map();
		const listeners = new Map();
		const pi = {
			registerProvider() {}, appendEntry() {},
			events: { on: (channel, listener) => { listeners.set(channel, listener); return () => listeners.delete(channel); }, emit: (channel, data) => listeners.get(channel)?.(data) },
			on(event, handler) { const all = handlers.get(event) ?? []; all.push(handler); handlers.set(event, all); },
		};
		const runtime = createBridgeHarness();
		registerBridge(pi, runtime);
		const shutdown = (sessionId) => {
			for (const handler of handlers.get("session_shutdown") ?? []) handler({ type: "session_shutdown" }, { sessionManager: { getSessionId: () => sessionId } });
		};
		return { pi, runtime, shutdown };
	}
	const mirror = (sessionId) => ({ sessionId, cursor: 2, cwd: process.cwd() });

	it("a session's shutdown keeps the mirrors of the other sessions still running, and only theirs", () => {
		const { runtime, shutdown } = registeredWithBus();
		let isChildRunning = true;
		rememberSessionCwd("pi-ending", process.cwd(), () => true);
		rememberSessionCwd("pi-running", process.cwd(), () => true);
		rememberSessionCwd("pi-child", process.cwd(), () => isChildRunning);
		try {
			runtime.setSharedSession("pi-ending", mirror("cc-ending"));
			runtime.setSharedSession("pi-running", mirror("cc-running"));
			runtime.setSharedSession("pi-child", mirror("cc-child"));
			runtime.setSharedSession("hive-worker", mirror("cc-worker"));
			// Disposed without session_shutdown, as an in-process child is.
			isChildRunning = false;
			shutdown("pi-ending");
			expect(runtime.getSharedSession("pi-ending")).toBe(null);
			expect(runtime.getSharedSession("hive-worker"), "no pi session runs under a nested conversation's ID").toBe(null);
			expect(runtime.getSharedSession("pi-child"), "a disposed child keeps nothing").toBe(null);
			expect(isSessionRegistered("pi-child")).toBe(false);
			expect(runtime.getSharedSession("pi-running")?.sessionId).toBe("cc-running");
		} finally {
			forgetSessionCwd("pi-ending");
			forgetSessionCwd("pi-running");
			forgetSessionCwd("pi-child");
			runtime.clearSessions();
		}
	});

	it("a nested conversation runs in the cwd announced on its session's bus until that session ends", () => {
		const { pi, shutdown } = registeredWithBus();
		const clone = "/tmp/hive-clone";
		pi.events.emit(SESSION_CWD_CHANNEL, { sessionId: "hive-worker", cwd: clone });
		expect(sessionCwdFor("hive-worker")).toBe(clone);
		shutdown("pi-host");
		expect(sessionCwdFor("hive-worker")).toBe(process.cwd());
	});
});
