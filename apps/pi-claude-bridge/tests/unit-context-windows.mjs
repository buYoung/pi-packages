/**
 * Compares the bridge's context-window policy with the installed SDKs, so an SDK
 * update that adds a model fails here until src/features/models/policy.ts covers it.
 *
 * Model ids come from @anthropic-ai/sdk's `Model` type; each window comes from the
 * bundled Claude Code's getContextUsage(), with a dummy key and an unreachable API.
 * Claude Code also reports 1M for ids it does not know, so a mismatch asks for a
 * check against the docs or a measurement. It does not prove a 1M window.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "vitest";
import { resolveClaudeCodeRuntimeModel } from "../src/features/models/policy.js";

const PRO = { plan: "pro", longContextExtraUsage: false };
const UNREACHABLE = "http://127.0.0.1:9";
const CONCURRENCY = 4;

function sdkModelIds() {
	const types = readFileSync(new URL("../node_modules/@anthropic-ai/sdk/resources/messages/messages.d.ts", import.meta.url), "utf8");
	const union = types.match(/export type Model = ([^;]+);/)?.[1] ?? "";
	return [...union.matchAll(/'(claude-[^']+)'/g)].map((match) => match[1])
		// Dated aliases are never registered, and pi-ai's catalog has no Mythos models.
		.filter((id) => !/-20\d{6}$/.test(id) && !id.startsWith("claude-mythos-"));
}

/** Window Claude Code uses for the bare id. No prompt is sent. */
async function claudeCodeWindow(model, root) {
	const abortController = new AbortController();
	const timer = setTimeout(() => abortController.abort(), 60_000);
	let endPrompt;
	const promptEnd = new Promise((resolve) => { endPrompt = resolve; });
	const active = query({
		prompt: (async function* () { await promptEnd; })(),
		options: {
			model, cwd: root, abortController,
			settingSources: [], tools: [], strictMcpConfig: true, persistSession: false,
			env: {
				PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root,
				ANTHROPIC_API_KEY: "offline", ANTHROPIC_BASE_URL: UNREACHABLE,
				HTTP_PROXY: UNREACHABLE, HTTPS_PROXY: UNREACHABLE,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			},
		},
	});
	try {
		return (await active.getContextUsage({ detail: "summary" })).rawMaxTokens;
	} finally {
		clearTimeout(timer);
		endPrompt();
		active.close();
	}
}

it("covers every model of the installed SDKs with Claude Code's default window", async () => {
	const ids = sdkModelIds();
	expect(ids.length, "could not read model ids from @anthropic-ai/sdk's Model type").toBeGreaterThan(0);
	const root = mkdtempSync(join(tmpdir(), "context-windows-"));
	const windows = {};
	try {
		const pending = [...ids];
		await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
			for (let id = pending.shift(); id; id = pending.shift()) windows[id] = await claudeCodeWindow(id, root);
		}));
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
	const mismatches = ids
		.map((id) => ({ id, bridge: resolveClaudeCodeRuntimeModel({ id }, PRO).contextWindow, claudeCode: windows[id] }))
		.filter(({ bridge, claudeCode }) => bridge !== claudeCode);
	expect(mismatches, "context windows differ from Claude Code; confirm them in Claude Code's docs or with diag/context-size.mjs, then update src/features/models/policy.ts").toStrictEqual([]);
});
