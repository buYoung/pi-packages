/**
 * Tool results route only to the calling session's parked query.
 *
 * A forked session copies its source's history, so when the source sits parked
 * on a tool call, the fork's first request ends with that same call and its
 * result. Matched by tool-call id alone, the request reached the source's
 * parked query: the fork claimed its pi stream, wrote into its Claude Code
 * stdin, and moved the source's cursor to the fork's message count. The
 * source's next turn then started clean with only its newest message.
 *
 * Driven through the provider with a mocked SDK query() (see setQuery) — no
 * Claude Code subprocess runs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Before importing the module: the bridge resolves config and CC paths at import
// time — point them at a throwaway dir so no real state is read or written.
const claudeDir = mkdtempSync(join(tmpdir(), "claude-bridge-tool-result-routing-cc-"));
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

// --- fake SDK query ---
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

// --- pi-side message builders ---
let clock = 0;
const user = (text) => ({ role: "user", content: text, timestamp: clock++ });
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: clock++ });

const settle = () => new Promise((r) => setTimeout(r, 20));
const readTool = { name: "read", description: "Read a fixture file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const editTool = { name: "edit", description: "Edit a fixture file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const writeTool = { name: "write", description: "Write a fixture file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const tools = [readTool];
const callWithTool = (sessionId, messages, callTools = tools) =>
	streamSimple(model, { messages, tools: callTools }, sessionId === undefined ? {} : { sessionId });
const settled = async (sessionId) => {
	for (let i = 0; i < 400 && [...testBridge.activeQueryContexts].some((c) => c.piSessionId === sessionId); i++) await new Promise((r) => setTimeout(r, 5));
	expect([...testBridge.activeQueryContexts].some((c) => c.piSessionId === sessionId), `${sessionId} settled`).toBeFalsy();
};

const listMcpTools = async (server) => {
	let reply;
	const transport = {
		start: async () => {},
		close: async () => {},
		send: async (message) => { if (message.id === 1) reply = message.result; },
	};
	await server.instance.connect(transport);
	try {
		transport.onmessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		for (let i = 0; i < 100 && !reply; i++) await new Promise((r) => setTimeout(r, 2));
		return (reply?.tools ?? []).map((t) => t.name);
	} finally {
		await server.instance.close();
	}
};

beforeEach(() => {
	resetSharedSession();
	calls.length = 0;
	scripts.length = 0;
	setQuery(({ options }) => {
		const script = scripts.shift();
		if (!script) throw new Error("no fake script queued");
		calls.push({ label: script.label, resume: options.resume, server: options.mcpServers?.["custom-tools"] });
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

describe("tool result routing", () => {
	it("a fork whose history ends with its source's parked tool result runs its own query", async () => {
		const A = "pi-source", F = "pi-fork";
		const first = user("first");

		scripts.push({ label: "A 1", steps: [init("cc-A"), result("a1")] });
		const a1 = await callWithTool(A, [first]).result();
		await settled(A);

		const g = gate();
		scripts.push({ label: "A parks", steps: [init("cc-A2"), ...toolUse("toolu_X"), g.wait, result("a2")] });
		const history = [first, a1, user("second")];
		const parked = await callWithTool(A, history).result();
		expect(parked.stopReason, "A sits at tool call X").toBe("toolUse");
		const source = [...testBridge.activeQueryContexts].find((c) => c.piSessionId === A);
		const sourceCursor = getSharedSession(A).cursor;

		// The fork's copied history ends with X's call and result, as A's will.
		scripts.push({ label: "fork", steps: [init("cc-F"), result("fork answer")] });
		const fork = callWithTool(F, [...history, parked, toolResult("toolu_X")]);
		await settle();

		expect(source.currentPiStream, "the fork does not claim A's parked query").not.toBe(fork);
		expect(source.pendingResults.has("toolu_X"), "nor hand it the result A is waiting for").toBe(false);
		expect(getSharedSession(A).cursor, "A's cursor stays where A's own turn left it").toBe(sourceCursor);
		expect(calls.at(-1).label, "the fork starts a query of its own").toBe("fork");
		expect(calls.at(-1).resume, "over a conversation rebuilt from its own history").not.toBe("cc-A");
		expect((await fork.result()).stopReason).toBe("stop");
		await settled(F);

		const finishing = callWithTool(A, [...history, parked, toolResult("toolu_X")]).result();
		g.open();
		expect((await finishing).stopReason, "A's own result still resumes its parked query").toBe("stop");
		await settled(A);
		expect(getSharedSession(A).sessionId).toBe("cc-A");
		expect(getSharedSession(A).cursor).toBe(5);
	});

	it("a writable swarm fork with a new user brief starts its own query with its own write tools", async () => {
		const A = "pi-plan", F = "pi-impl";
		const first = user("plan the change");

		const g = gate();
		scripts.push({ label: "A parks read-only", steps: [init("cc-plan"), ...toolUse("toolu_wait"), g.wait, result("plan done")] });
		const parked = await callWithTool(A, [first], [readTool]).result();
		expect(parked.stopReason).toBe("toolUse");
		const source = [...testBridge.activeQueryContexts].find((c) => c.piSessionId === A);

		// Swarm forks the parked read-only session, appends the new assignment brief, and grants edit/write tools.
		scripts.push({ label: "impl fork", steps: [init("cc-impl"), result("implemented")] });
		const fork = callWithTool(
			F,
			[first, parked, toolResult("toolu_wait"), user("implement the approved plan")],
			[readTool, editTool, writeTool],
		);
		await settle();

		expect(source.currentPiStream, "the writable fork does not claim the read-only source's query").not.toBe(fork);
		expect(calls.at(-1).label).toBe("impl fork");
		expect(await listMcpTools(calls.at(-1).server)).toEqual(["read", "edit", "write"]);
		expect((await fork.result()).stopReason).toBe("stop");
		await settled(F);

		const finishing = callWithTool(A, [first, parked, toolResult("toolu_wait")], [readTool]).result();
		g.open();
		expect((await finishing).stopReason).toBe("stop");
		await settled(A);
	});

	it("an unattributed call without a session id does not hijack a named session's parked query", async () => {
		const A = "pi-named";
		const first = user("first");

		const g = gate();
		scripts.push({ label: "A parks", steps: [init("cc-named"), ...toolUse("toolu_named"), g.wait, result("named done")] });
		const parked = await callWithTool(A, [first]).result();
		expect(parked.stopReason).toBe("toolUse");
		const source = [...testBridge.activeQueryContexts].find((c) => c.piSessionId === A);

		scripts.push({ label: "unattributed", steps: [init("cc-anon"), result("anon answer")] });
		const anon = callWithTool(undefined, [first, parked, toolResult("toolu_named")]);
		await settle();

		expect(source.currentPiStream, "unattributed call must not hijack named session").not.toBe(anon);
		expect(source.pendingResults.has("toolu_named")).toBe(false);
		expect(calls.at(-1).label).toBe("unattributed");
		expect((await anon.result()).stopReason).toBe("stop");
		await settled(null);

		const finishing = callWithTool(A, [first, parked, toolResult("toolu_named")]).result();
		g.open();
		expect((await finishing).stopReason).toBe("stop");
		await settled(A);
	});
});
