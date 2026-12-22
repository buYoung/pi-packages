import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { type AttachTarget, attachAudio } from "./attach.ts";

interface McpAudioBlock {
  type: "audio";
  data: string;
  mimeType: string;
}

/** MCP tools keep the blocks the server sent in `structuredContent`. */
function audioBlocksOf(structuredContent: unknown): McpAudioBlock[] {
  const blocks = (structuredContent as { content?: unknown } | undefined)?.content;
  return Array.isArray(blocks)
    ? blocks.filter((block) => block?.type === "audio" && typeof block.data === "string")
    : [];
}

/** The result of an MCP tool with its audio, or undefined when it has none. */
export function attachMcpResult(event: ToolResultEvent, target: AttachTarget): ToolResultEventResult | undefined {
  const content = [...event.content];
  let hasAudio = false;
  for (const block of audioBlocksOf(event.structuredContent)) {
    const text = attachAudio(event.toolName, Buffer.from(block.data, "base64"), target);
    if (!text) continue;
    hasAudio = true;
    // Pi leaves this text in place of audio, unless it joined and cut the texts of a long result.
    const omitted = `[audio ${block.mimeType} omitted]`;
    const index = content.findIndex((part) => part.type === "text" && part.text === omitted);
    if (index === -1) content.push({ type: "text", text });
    else content[index] = { type: "text", text };
  }
  return hasAudio ? { content, structuredContent: event.structuredContent } : undefined;
}
