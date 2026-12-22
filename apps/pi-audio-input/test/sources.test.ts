import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ASTRA, NEON, startSession } from "./fake-pi.ts";

const HEADERS = {
  wav: Buffer.from("RIFF\0\0\0\0WAVEfmt "),
  mp3: Buffer.from("ID3\x04"),
  m4a: Buffer.from("\0\0\0\x1cftypM4A "),
  ogg: Buffer.from("OggS\0"),
  webm: Buffer.from("1a45dfa3", "hex"),
};
const WAV_LINE = /^\[Audio #[0-9a-f]{16} clip\.wav \(wav, 16B\)\]$/;
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pi-audio-input-"));
  for (const [format, bytes] of Object.entries(HEADERS)) writeFileSync(join(cwd, `clip.${format}`), bytes);
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe("read", () => {
  test.each(Object.keys(HEADERS))("attaches a %s file", async (format) => {
    const session = startSession({ model: ASTRA, cwd });
    const result = await session.read(`clip.${format}`);
    expect(result.content[0].text).toContain(`clip.${format} (${format}, `);
    expect(session.entries[0].data).toMatchObject({
      format,
      data: HEADERS[format as keyof typeof HEADERS].toString("base64"),
    });
  });

  test("stores the same file once", async () => {
    const session = startSession({ model: ASTRA, cwd });
    expect(await session.read("clip.wav")).toEqual(await session.read(join(cwd, "clip.wav")));
    expect(session.entries).toHaveLength(1);
  });

  test("leaves files that are not audio alone", async () => {
    writeFileSync(join(cwd, "text.wav"), "not audio");
    writeFileSync(join(cwd, "video.webm"), Buffer.concat([HEADERS.webm, Buffer.from("V_VP9")]));
    writeFileSync(join(cwd, "empty.mp3"), "");
    const session = startSession({ model: ASTRA, cwd });
    for (const name of ["text.wav", "video.webm", "empty.mp3", "missing.wav"])
      expect(await session.read(name)).toBeUndefined();
    expect(session.entries).toHaveLength(0);
  });

  test("does not attach a file over the model's limit", async () => {
    writeFileSync(join(cwd, "long.wav"), Buffer.concat([HEADERS.wav, Buffer.alloc(16_000_000)]));
    const session = startSession({ model: NEON, cwd });
    expect((await session.read("long.wav")).content[0].text).toBe(
      "[Audio long.wav not attached: 15.3MB is over the model's 14.3MB limit]",
    );
    expect(session.entries).toHaveLength(0);
  });

  test("leaves the result of a nested call alone", async () => {
    expect(await startSession({ model: ASTRA, cwd }).read("clip.wav", { parentToolCallId: "script" })).toBeUndefined();
  });
});

test("@file arguments are attached in place", async () => {
  const session = startSession({ model: ASTRA, cwd });
  const block = (name: string) => `<file name="${join(cwd, name)}">\nRIFF\n</file>\n`;
  writeFileSync(join(cwd, "notes.md"), "notes");
  const { text } = await session.emit("input", { text: `${block("notes.md")}${block("clip.wav")}What is this?` });
  const [line, question] = text.slice(block("notes.md").length).split("\n");
  expect(text.startsWith(block("notes.md"))).toBe(true);
  expect(line).toMatch(WAV_LINE);
  expect(question).toBe("What is this?");
});

describe("MCP results", () => {
  const audio = { type: "audio", data: HEADERS.wav.toString("base64"), mimeType: "audio/wav" };
  const call = (content: object[], blocks: object[]) =>
    startSession({ model: ASTRA }).emit("tool_result", {
      toolName: "mcp__clips__get",
      input: {},
      content,
      structuredContent: { content: blocks },
    });

  test("attach audio where Pi left it out", async () => {
    const before = { type: "text", text: "Here:" };
    const result = await call([before, { type: "text", text: "[audio audio/wav omitted]" }], [before, audio]);
    expect(result.content[0]).toEqual(before);
    expect(result.content[1].text).toContain("mcp__clips__get (wav, 16B)");
    expect(result.content).toHaveLength(2);
    expect(result.structuredContent).toEqual({ content: [before, audio] });
  });

  test("attach audio at the end of a result Pi cut", async () => {
    const result = await call([{ type: "text", text: "Warning: truncated" }], [audio]);
    expect(result.content).toHaveLength(2);
  });

  test("without audio stay as they are", async () => {
    expect(await call([{ type: "text", text: "hi" }], [{ type: "text", text: "hi" }])).toBeUndefined();
  });
});

test("other models leave Pi as it is", async () => {
  const session = startSession({ model: { api: "openai-responses", id: "gpt-6.2-astra" }, cwd });
  const systemPromptOptions = { toolGuidelines: {} };
  session.emit("before_agent_start", { systemPromptOptions });
  expect(systemPromptOptions.toolGuidelines).toEqual({});
  expect(await session.read("clip.wav")).toBeUndefined();
  expect(
    await session.emit("input", { text: `<file name="${join(cwd, "clip.wav")}">\nRIFF\n</file>` }),
  ).toBeUndefined();
});
