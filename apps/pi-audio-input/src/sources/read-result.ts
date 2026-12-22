import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { type AttachTarget, attachAudioFile } from "./attach.ts";

/** The result of `read` with the audio file it opened, which Pi decodes as text. */
export async function attachReadResult(
  event: Extract<ToolResultEvent, { toolName: "read" }>,
  cwd: string,
  target: AttachTarget,
): Promise<ToolResultEventResult | undefined> {
  if (event.isError || typeof event.input.path !== "string") return undefined;
  const path = resolve(cwd, event.input.path.replace(/^~(?=\/)/, homedir()));
  const text = await attachAudioFile(path, target);
  return text ? { content: [{ type: "text", text }], details: {} } : undefined;
}
