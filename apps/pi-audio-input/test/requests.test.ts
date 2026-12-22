import { describe, expect, test } from "vitest";
import { ASTRA, NEON, startSession } from "./fake-pi.ts";

const lineOf = (digit: string) => `[Audio #${digit.repeat(16)} clip.m4a (m4a, 1KB)]`;
const entryOf = (digit: string, data = `data${digit}`) => ({
  type: "custom",
  customType: "pi-audio-input.clip",
  data: { id: digit.repeat(16), format: "m4a", data },
});

describe.each([
  ["openai-codex", ASTRA],
  ["openai", { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra" }],
])("Responses requests to %s", (_provider, model) => {
  const audio = { type: "input_audio", audio_url: "data:audio/mp4;base64,data1" };

  test("carry clips after their lines", () => {
    const text = { type: "input_text", text: `${lineOf("1")}\nlisten` };
    const image = { type: "input_image", image_url: "data:" };
    const answer = { role: "assistant", content: [{ type: "output_text", text: lineOf("1") }] };
    expect(
      startSession({ model, entries: [entryOf("1")] }).request([
        { role: "user", content: [text, image] },
        answer,
        { type: "function_call_output", call_id: "c", output: lineOf("1") },
      ]).input,
    ).toEqual([
      { role: "user", content: [text, audio, image] },
      answer,
      { type: "function_call_output", call_id: "c", output: [{ type: "input_text", text: lineOf("1") }, audio] },
    ]);
  });
});

test("Interactions requests carry clips after their lines", () => {
  const audio = { type: "audio", mime_type: "audio/m4a", data: "data1" };
  const text = { type: "text", text: lineOf("1") };
  expect(
    startSession({ model: NEON, entries: [entryOf("1")] }).request([
      { type: "user_input", content: [text] },
      { type: "function_result", call_id: "c", result: lineOf("1") },
    ]).input,
  ).toEqual([
    { type: "user_input", content: [text, audio] },
    { type: "function_result", call_id: "c", result: [text, audio] },
  ]);
});

test("the newest clips are kept when a request has no room for all", () => {
  const entries = ["1", "2", "3"].map((digit) => entryOf(digit, digit.repeat(9_000_000)));
  const { input } = startSession({ model: NEON, entries }).request(
    ["1", "2", "3"].map((digit) => ({ type: "user_input", content: [{ type: "text", text: lineOf(digit) }] })),
  );
  expect(input.map((item: any) => item.content.length)).toEqual([1, 2, 2]);
  expect(input[0].content[0].text).toBe(
    "[Audio #1111111111111111 clip.m4a (m4a, 1KB), not sent: the request is too large]",
  );
});

test("requests without clips, or for another model, are unchanged", () => {
  const session = startSession({ model: ASTRA, entries: [entryOf("1")] });
  const ask = (text: string) => [{ role: "user", content: [{ type: "input_text", text }] }];
  expect(session.request(ask("hello"))).toBeUndefined();
  expect(session.request(ask(lineOf("9")))).toBeUndefined();
  expect(session.request(ask(`quoted ${lineOf("1")}`))).toBeUndefined();
  expect(session.request(ask(lineOf("1")), { id: "gpt-6-luna" })).toBeUndefined();
});
