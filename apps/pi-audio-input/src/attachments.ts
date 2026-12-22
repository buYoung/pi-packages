import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import {
  type ExtensionContext,
  formatSize,
  isReadToolResult,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { type ClipStore, detectAudioFormat } from "./clips.ts";
import { maxClipBytes } from "./requests.ts";

const AUDIO_FILE = /\.(?:wav|mp3|m4a|ogg|webm)$/i;
/** What Pi makes of an `@file` argument: the whole file decoded as text. */
const FILE_ARGUMENT = /<file name="([^"\n]+)">\n[\s\S]*?\n<\/file>/g;

function attach(name: string, bytes: Buffer, clips: ClipStore, ctx: ExtensionContext): string | undefined {
  const format = detectAudioFormat(bytes);
  return format && clips.add(name, format, bytes, ctx.sessionManager.getBranch());
}

function tooLarge(name: string, size: number, limit: number): string {
  return `[Audio ${name} not attached: ${formatSize(size)} is over the model's ${formatSize(limit)} limit]`;
}

/** The text that stands for the audio file at `path`, or undefined when it is not a supported audio file. */
async function attachFile(
  path: string,
  limit: number,
  clips: ClipStore,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  if (!AUDIO_FILE.test(path)) return undefined;
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile()) return undefined;
  if (file.size > limit) return tooLarge(basename(path), file.size, limit);
  return attach(basename(path), await readFile(path), clips, ctx);
}

/** `text` with the audio files given as `@file` arguments attached, or undefined when it has none. */
export async function attachFileArguments(
  text: string,
  clips: ClipStore,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  const limit = maxClipBytes(ctx.model);
  if (!limit) return undefined;
  let attached = "";
  let end = 0;
  for (const block of text.matchAll(FILE_ARGUMENT)) {
    const line = await attachFile(block[1], limit, clips, ctx);
    if (!line) continue;
    attached += text.slice(end, block.index) + line;
    end = block.index + block[0].length;
  }
  return end > 0 ? attached + text.slice(end) : undefined;
}

interface McpAudio {
  type: "audio";
  data: string;
  mimeType: string;
}

function mcpAudioOf(structuredContent: unknown): McpAudio[] {
  const blocks = (structuredContent as { content?: unknown } | undefined)?.content;
  return Array.isArray(blocks)
    ? blocks.filter((block) => block?.type === "audio" && typeof block.data === "string")
    : [];
}

/** The result with its audio attached: an audio file `read` opened, or the audio blocks of an MCP tool. */
export async function attachToolResult(
  event: ToolResultEvent,
  clips: ClipStore,
  ctx: ExtensionContext,
): Promise<ToolResultEventResult | undefined> {
  const limit = maxClipBytes(ctx.model);
  // The result of a nested call goes to the script that made it, not to the model.
  if (!limit || event.parentToolCallId) return undefined;

  if (isReadToolResult(event)) {
    if (event.isError || typeof event.input.path !== "string") return undefined;
    const path = resolve(ctx.cwd, event.input.path.replace(/^~(?=\/)/, homedir()));
    const text = await attachFile(path, limit, clips, ctx);
    return text ? { content: [{ type: "text", text }], details: {} } : undefined;
  }

  const content = [...event.content];
  let hasAudio = false;
  for (const audio of mcpAudioOf(event.structuredContent)) {
    const bytes = Buffer.from(audio.data, "base64");
    const text =
      bytes.length > limit ? tooLarge(event.toolName, bytes.length, limit) : attach(event.toolName, bytes, clips, ctx);
    if (!text) continue;
    hasAudio = true;
    // Pi leaves this text in place of audio, unless it joined and cut the texts of a long result.
    const index = content.findIndex(
      (block) => block.type === "text" && block.text === `[audio ${audio.mimeType} omitted]`,
    );
    content.splice(index === -1 ? content.length : index, index === -1 ? 0 : 1, { type: "text", text });
  }
  return hasAudio ? { content, structuredContent: event.structuredContent } : undefined;
}
