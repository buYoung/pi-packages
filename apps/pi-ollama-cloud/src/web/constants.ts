import { CACHE_TTL_MS, FAIL_TTL_MS } from "../cache/storage.ts";
export const WEB_TOOLS_TIMEOUT_MS = 15000;

/** Output sizes and cache retention that web tool results and descriptions report. */
export interface WebToolLimits {
  // Search snippets and fetch chunks are capped so a single call never floods the
  // context window; the agent pages through long pages with offset/full.
  snippetLimit: number;
  readChunk: number;
  successTtlHours: number;
  failTtlMinutes: number;
}

/** Express the cache retention in the units the tools report. */
export function createWebToolLimits(options: {
  snippetLimit: number;
  readChunk: number;
  ttlMs: number;
  failTtlMs: number;
}): WebToolLimits {
  return {
    snippetLimit: options.snippetLimit,
    readChunk: options.readChunk,
    successTtlHours: options.ttlMs / 3_600_000,
    failTtlMinutes: Math.round(options.failTtlMs / 60_000),
  };
}

/** Values without environment overrides; the extension passes the ones pi/config.ts reads. */
export const DEFAULT_WEB_TOOL_LIMITS = createWebToolLimits({
  snippetLimit: 500,
  readChunk: 3000,
  ttlMs: CACHE_TTL_MS,
  failTtlMs: FAIL_TTL_MS,
});
