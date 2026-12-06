import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

export interface ProviderErrorsServices {
	readonly describeRateLimitFailure: (rejection: { rateLimitType?: string; resetsAt?: number }, failure: string) => string;
	readonly errorMessage: (err: unknown) => string;
	readonly resultErrorText: (message: SDKMessage) => string | undefined;
}

export type MarkRebuildHook = (sessionId: string | null, event: string) => void;

export type ReleaseSessionQueriesHook = (sessionId: string) => void;

export interface InstanceRegistryServices {
	bindRebuildHook(hook: MarkRebuildHook): void;
	bindReleaseHook(hook: ReleaseSessionQueriesHook): void;
	enlistRebuildHook(): void;
	withdrawRebuildHook(): void;
	enlistReleaseHook(): void;
	withdrawReleaseHook(): void;
	sponsorMarkRebuildForSession(sessionId: string | null, event: string): void;
	sponsorReleaseSessionQueries(sessionId: string): void;
}

export type UsageWindow = { utilization?: number; resetsAt?: number };

export type RateLimitInfo = {
	status?: string;
	resetsAt?: number;
	rateLimitType?: string;
	overageStatus?: string;
	overageResetsAt?: number;
	unifiedWindows?: Record<string, UsageWindow | undefined>;
};

/**
 * The usage counters Claude Code reports, mirroring `Usage` / `MessageDeltaUsage` in
 * @anthropic-ai/sdk. Every field is optional because `message_start`, `message_delta` and a
 * complete assistant message each carry a different subset.
 *
 * Not `Record<string, number | undefined>`: an index signature makes every property access
 * typecheck, which is what hid a read of `usage.reasoning_tokens` — a field no SDK version
 * has — for months.
 */
export type SdkUsage = {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_read_input_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	output_tokens_details?: { thinking_tokens?: number | null } | null;
};

/** What updateUsage derived but does not store on the message, for the debug line in index.ts. */
export type UsageReport = {
	/** Cache-read share of the prompt, rounded to a whole percentage; 0 when the prompt is empty. */
	cachePct: number;
	/** Thinking tokens carried by THIS frame, absent when it carried none. Distinct from
	 *  `output.usage.reasoning`, which keeps the last value seen across frames. */
	reasoning?: number;
};
