import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../configuration/types.js";
import { claudeCodeSettings } from "../storage/configuration.js";

const CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];

function providerClaudeSettings(provider: Config["provider"] = {}) {
	return {
		...claudeCodeSettings(provider),
		claudeMdExcludes: CLAUDE_MD_EXCLUDES,
		includeGitInstructions: false,
		disableAllHooks: true,
	};
}

export function buildProviderLaunchSettings(provider: Config["provider"] = {}): Partial<Options> {
	return {
		tools: [],
		permissionMode: "dontAsk",
		allowedTools: ["mcp__custom-tools"],
		includePartialMessages: true,
		settings: {
			...providerClaudeSettings(provider),
			// Unset, Claude Code uses 5 minutes on an API key and once a subscription exceeds
			// its usage limits. CLAUDE_CODE_PROMPT_CACHE_TTL in the child env still takes precedence.
			promptCacheTtl: "1h",
		},
		strictMcpConfig: true,
		...(provider.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: provider.pathToClaudeCodeExecutable } : {}),
	};
}

/** A side request (a review, a background summary) runs the provider's tool bridge without the user's
 *  memory or skills. Without prior history it leaves no session file; with history it resumes a
 *  throwaway session that completion deletes. */
export function buildSideLaunchSettings(provider: Config["provider"] = {}, hasHistory = false): Partial<Options> {
	const launch = buildProviderLaunchSettings(provider);
	return {
		...launch,
		settings: { ...providerClaudeSettings(provider), autoMemoryEnabled: false },
		skills: [],
		...(hasHistory ? {} : { persistSession: false }),
	};
}

export function buildSummaryLaunchSettings(provider: Config["provider"] = {}): Partial<Options> {
	return {
		settings: { autoMemoryEnabled: false, claudeMdExcludes: CLAUDE_MD_EXCLUDES, disableAllHooks: true },
		tools: [],
		strictMcpConfig: true,
		// Keep user/project/local env and apiKeyHelper settings, not their prompts or hooks.
		skills: [],
		persistSession: false,
		maxTurns: 1,
		...(provider.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: provider.pathToClaudeCodeExecutable } : {}),
	};
}
