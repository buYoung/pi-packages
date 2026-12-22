import type { AudioApi } from "./requests/audio-api.ts";
import { googleInteractions } from "./requests/google-interactions.ts";
import { openaiResponses } from "./requests/openai-responses.ts";

/** Pi's own model list does not say which models take audio. */
const AUDIO_MODELS: ReadonlySet<string> = new Set([
  "gpt-6.3-astra",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-4-carbon",
  "gemini-helium",
  "gemini-3.5-flash-lite",
]);

/** By the API Pi calls a model with. Providers offer the same model through different APIs. */
const AUDIO_APIS: Readonly<Record<string, AudioApi>> = {
  "openai-codex-responses": openaiResponses,
  "openai-responses": openaiResponses,
  "google-interactions": googleInteractions,
};

/** How to send audio to `model`, or undefined when it does not take audio or its API is not supported. */
export function audioApiFor(model: { id: string; api: string } | undefined): AudioApi | undefined {
  return model && AUDIO_MODELS.has(model.id) ? AUDIO_APIS[model.api] : undefined;
}
