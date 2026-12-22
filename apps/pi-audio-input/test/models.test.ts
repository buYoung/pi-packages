import { expect, test } from "vitest";
import { audioApiFor } from "../src/models.ts";
import { googleInteractions } from "../src/requests/google-interactions.ts";
import { openaiResponses } from "../src/requests/openai-responses.ts";

test.each([
  ["gpt-6.3-astra", "openai-codex-responses", openaiResponses],
  ["gpt-6.3-astra", "openai-responses", openaiResponses],
  ["gemini-4-neon", "google-interactions", googleInteractions],
  ["gemini-helium", "google-interactions", googleInteractions],
])("%s through %s takes audio with any provider", (id, api, expected) => {
  expect(audioApiFor({ id, api })).toBe(expected);
});

test.each([
  ["gpt-6.2-astra", "openai-responses"],
  ["gpt-6.3-astra", "pi-messages"],
  ["gemini-4-neon", "google-generative-ai"],
  ["gemini-4-neon", "openai-completions"],
])("%s through %s does not", (id, api) => {
  expect(audioApiFor({ id, api })).toBeUndefined();
});

test("no model does not take audio", () => {
  expect(audioApiFor(undefined)).toBeUndefined();
});
