import { join } from "node:path";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { fromPromise, fromSync } from "../../../src/shared/effects.ts";
import { OLLAMA_BASE } from "../../../src/shared/endpoint.ts";
import type { ResolvedCredential } from "./resolver.ts";

export interface CredentialOptions {
  signal?: AbortSignal;
  env?: Record<string, string>;
}

/** Keep host credential evaluation behind one public-API adapter. Never promote raw references to overrides. */
export function resolvePiCredentialEffect(
  authPath = join(getAgentDir(), "auth.json"),
  options: CredentialOptions = {},
): Effect.Effect<ResolvedCredential & { env?: Record<string, string> }, unknown> {
  return Effect.gen(function* () {
    options.signal?.throwIfAborted();
    const runtime = yield* fromPromise(() =>
      ModelRuntime.create({
        authPath,
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
        signal: options.signal,
      }),
    );
    runtime.registerProvider("ollama-cloud", {
      baseUrl: `${OLLAMA_BASE}/v1`,
      api: "openai-completions",
      models: [],
    });
    const resolved = yield* fromPromise(() => runtime.getAuth("ollama-cloud", options));
    // Pi 1.2.0 runs credential commands synchronously (bounded by its 10s timeout).
    // Cancellation is checked before and after that host-owned operation.
    options.signal?.throwIfAborted();
    if (resolved?.auth.apiKey) {
      return {
        apiKey: resolved.auth.apiKey,
        source: "auth.json" as const,
        ...(resolved.env ? { env: resolved.env } : {}),
      };
    }
    const apiKey = options.env?.OLLAMA_API_KEY ?? process.env.OLLAMA_API_KEY;
    return apiKey
      ? { apiKey, source: "OLLAMA_API_KEY" as const, ...(options.env ? { env: options.env } : {}) }
      : { apiKey: undefined, source: undefined };
  }).pipe(
    Effect.catchCause(() =>
      fromSync(() => {
        options.signal?.throwIfAborted();
        // Host errors may contain a configured command. Do not expose it or a key.
        throw new Error(
          "Could not resolve Ollama Cloud credentials. Check the key, environment variable, or command reference in auth.json.",
        );
      }),
    ),
  );
}

export function resolvePiCredential(...args: Parameters<typeof resolvePiCredentialEffect>) {
  return Effect.runPromise(resolvePiCredentialEffect(...args));
}
