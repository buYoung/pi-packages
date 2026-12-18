/**
 * Requests that are not a pi session's own conversation: side requests marked
 * with pi-ai's `disableContinuation` (an automatic review, a background summary),
 * reentrant queries under a busy session's ID, and calls without a session ID.
 *
 * They run on a throwaway Claude Code session. None of them may resume, adopt,
 * rebuild, move the cursor of, mark or consume the rewrite of a session's
 * conversation. The SDK query is mocked (see setQuery); no Claude Code runs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { getSessionPath } from "cc-session-io";
import { tmpdir } from "node:os";
import { join } from "node:path";

const claudeDir = mkdtempSync(join(tmpdir(), "claude-bridge-side-requests-cc-"));
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.on("exit", () => rmSync(claudeDir, { recursive: true, force: true }));

const { testBridge } = await import("../tools/verify/fixture-entry.js");
const { setQuery, getSharedSession, resetSharedSession } = testBridge;

const mod = await import("../tools/verify/fixture-entry.js");
let providerConfig;
mod.default({
	on: () => {},
	registerProvider: (_name, config) => { providerConfig = config; },
	events: { on: () => () => {}, emit() {} },
	registerTool: () => {},
});
const streamSimple = providerConfig.streamSimple;
const model = providerConfig.models[0];

const calls = [];
const scripts = [];
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { wait: () => p, open }; };
const init = (id) => ({ type: "system", subtype: "init", session_id: id });
const ev = (event) => ({ type: "stream_event", event });
const toolUse = (id) => [
	ev({ type: "message_start", message: { id: `msg_${id}`, usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__custom-tools__read", input: {} } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }),
	ev({ type: "message_stop" }),
];
const result = (text) => ({ type: "result", subtype: "success", is_error: false, result: text });

let clock = 0;
const user = (text) => ({ role: "user", content: text, timestamp: clock++ });
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: clock++ });
const tools = [{ name: "read", description: "Read a fixture file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const call = (sessionId, messages, signal) => streamSimple(model, { messages, tools }, { sessionId, signal });
const idle = async () => {
	for (let i = 0; i < 400 && testBridge.activeQueryContexts.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
	expect(testBridge.activeQueryContexts.size, "every query settled").toBe(0);
};

/** One completed turn, so the session has a conversation (cc-P, cursor 1) to protect. */
async function conversation(P) {
	const u1 = user("first");
	scripts.push({ label: "P 1", steps: [init("cc-P"), result("p1")] });
	const a1 = await call(P, [u1]).result();
	await idle();
	expect(getSharedSession(P)?.sessionId).toBe("cc-P");
	return { u1, a1 };
}

beforeEach(() => {
	resetSharedSession();
	calls.length = 0;
	scripts.length = 0;
	setQuery(({ options }) => {
		const script = scripts.shift();
		if (!script) throw new Error("no fake script queued");
		calls.push({ label: script.label, resume: options.resume, options });
		let closed = false, markClosed;
		const closing = new Promise((r) => { markClosed = r; });
		const gen = (async function* () {
			for (const step of script.steps) {
				if (typeof step === "function") { await Promise.race([step(), closing]); if (closed) return; continue; }
				yield options.resume && step.type === "system" ? { ...step, session_id: options.resume } : step;
			}
		})();
		gen.interrupt = async () => {};
		gen.close = () => { closed = true; markClosed(); };
		return gen;
	});
});

afterEach(() => {
	setQuery(null);
});

describe("requests that are not a session's own conversation", () => {
	it("a side request under an idle conversation's ID runs with its own prompt and tools and leaves that conversation alone", async () => {
		const P = "pi-reviewed";
		const { u1, a1 } = await conversation(P);
		const mirror = { ...getSharedSession(P) };

		const side = (messages) => streamSimple(model, { systemPrompt: "Review policy: answer with a JSON outcome.", messages, tools },
			{ sessionId: P, cacheRetention: "none", disableContinuation: true });
		const g = gate();
		scripts.push({ label: "review", steps: [init("cc-review"), ...toolUse("toolu_R1"), g.wait, result('{"outcome":"allow"}')] });
		const request = [user("Review this action.")];
		const parked = await side(request).result();
		expect(parked.stopReason, "the review's own tool call reaches its caller").toBe("toolUse");
		const options = calls.at(-1).options;
		expect(options.systemPrompt, "the caller's prompt is sent whole, without prompt capture").toBe("Review policy: answer with a JSON outcome.");
		expect(options.resume, "the review starts on no conversation").toBe(undefined);
		expect(options.persistSession, "and leaves no session file").toBe(false);
		expect(options.mcpServers, "with its tools").toBeTruthy();

		const finishing = side([...request, parked, toolResult("toolu_R1")]).result();
		g.open();
		const answer = await finishing;
		expect(answer.stopReason).toBe("stop");
		expect(answer.content).toStrictEqual([{ type: "text", text: '{"outcome":"allow"}' }]);
		expect(calls.length, "the tool result continues the same review query").toBe(2);
		await idle();
		expect(getSharedSession(P), "the conversation's mirror is unchanged").toStrictEqual(mirror);

		scripts.push({ label: "P 2", steps: [init("cc-P"), result("p2")] });
		await call(P, [u1, a1, user("second")]).result();
		expect(calls.at(-1).resume, "the conversation resumes its own session").toBe("cc-P");
		await idle();
	});

	it("a reentrant query under a busy conversation's ID neither moves its cursor nor marks it or takes its rewrite", async () => {
		const P = "pi-busy";
		const { u1, a1 } = await conversation(P);
		const gP = gate();
		scripts.push({ label: "P parks", steps: [init("cc-P"), ...toolUse("toolu_P2"), gP.wait, result("p2")] });
		const history = [u1, a1, user("second")];
		const parkedP = await call(P, history).result();
		expect(parkedP.stopReason).toBe("toolUse");
		const before = { ...getSharedSession(P) };

		// Aborted reentrant query: the conversation's mirror is not armed for a rebuild.
		const abort = new AbortController();
		scripts.push({ label: "aborted", steps: [init("cc-aborted"), ...toolUse("toolu_A1"), gate().wait, result("unreachable")] });
		expect((await call(P, [user("side question")], abort.signal).result()).stopReason).toBe("toolUse");
		abort.abort();
		for (let i = 0; i < 400 && [...testBridge.activeQueryContexts].some((c) => c.turnToolCallIds.includes("toolu_A1")); i++) await new Promise((r) => setTimeout(r, 5));
		expect(getSharedSession(P), "an aborted reentrant query leaves the mirror as it was").toStrictEqual(before);

		// A reentrant tool round: no cursor move, no staleness from the conversation's rewrite.
		const gR = gate();
		scripts.push({ label: "reentrant", steps: [init("cc-R"), ...toolUse("toolu_R1"), gR.wait, result("r")] });
		const side = [user("another side question")];
		const parkedR = await call(P, side).result();
		testBridge.markRebuildForSession(P, "test-compact");
		const reentrant = [...testBridge.activeQueryContexts].find((c) => c.turnToolCallIds.includes("toolu_R1"));
		expect(reentrant?.historyStale, "a rewrite of the conversation does not discard the reentrant query").toBe(false);
		const finishingR = call(P, [...side, parkedR, toolResult("toolu_R1")]).result();
		gR.open();
		expect((await finishingR).stopReason).toBe("stop");
		expect(getSharedSession(P).cursor, "the conversation's cursor stays where its own turn put it").toBe(before.cursor);
		expect(testBridge.historyRewrittenBySession.has(P), "the conversation's rewrite stays armed for its own next query").toBe(true);

		// The conversation's own result now meets its rewrite and rebuilds.
		scripts.push({ label: "P rebuilt", steps: [init("cc-P"), result("p2")] });
		const finishingP = call(P, [...history, parkedP, toolResult("toolu_P2")]).result();
		gP.open();
		expect((await finishingP).stopReason).toBe("stop");
		expect(testBridge.historyRewrittenBySession.has(P)).toBe(false);
		await idle();
	});

	it("calls without a session ID never share a conversation", async () => {
		scripts.push({ label: "A", steps: [init("cc-A"), result("a")] });
		const first = user("one");
		const a = await streamSimple(model, { messages: [first], tools }, {}).result();
		await idle();
		scripts.push({ label: "B", steps: [init("cc-B"), result("b")] });
		await streamSimple(model, { messages: [first, a, user("two")], tools }, {}).result();
		await idle();
		const resumed = calls.at(-1).resume;
		expect(resumed, "the second call carries its own history").toBeTruthy();
		expect(resumed, "but not the first call's session").not.toBe("cc-A");
		expect(getSharedSession(null), "no shared bucket is recorded").toBe(null);
		expect(existsSync(getSessionPath(resumed, process.cwd(), claudeDir)), "its throwaway session is deleted").toBe(false);
	});

	it("a session ID no pi session owns, or a call that fails before its query, leaves no top-level query state", async () => {
		scripts.push({ label: "worker", steps: [init("cc-worker"), result("w")] });
		await call("hive-worker", [user("task")]).result();
		await idle();
		expect(testBridge.sessionQueryContexts.has("hive-worker")).toBe(false);

		const failed = await streamSimple(model, { systemPrompt: "Not a prompt Pi assembled.", messages: [user("task")], tools }, { sessionId: "pi-unknown-prompt" }).result();
		expect(failed.stopReason).toBe("error");
		expect(testBridge.sessionQueryContexts.has("pi-unknown-prompt")).toBe(false);
	});
});
