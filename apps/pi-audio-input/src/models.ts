import type { AudioApi } from "./requests/audio-api.ts";
import { googleInteractions } from "./requests/google-interactions.ts";
import { openaiResponses } from "./requests/openai-responses.ts";

/** The models that take audio, by Pi provider. Pi's own model list does not say which ones do. */
const AUDIO_MODELS: Record<string, { api: AudioApi; ids: readonly string[] }> = {
  "openai-codex": { api: openaiResponses, ids: ["gpt-6.3-astra"] },
  "google-ai-ultra": {
    api: googleInteractions,
    ids: ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-helium", "gemini-3.5-flash-lite"],
  },
};

/** How to send audio to `model`, or undefined when it does not take audio. */
export function audioApiFor(model: { provider: string; id: string } | undefined): AudioApi | undefined {
  if (!model) return undefined;
  const supported = AUDIO_MODELS[model.provider];
  return supported?.ids.includes(model.id) ? supported.api : undefined;
}
