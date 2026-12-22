import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { type AudioFormat, detectAudioFormat, hasAudioFileName } from "../clips/format.ts";
import { clipLine, tooLargeLine } from "../clips/line.ts";
import type { AudioClip } from "../clips/store.ts";

/** Where a source attaches the audio it finds. */
export interface AttachTarget {
  /** The largest clip the model takes. */
  maxBytes: number;
  addClip(format: AudioFormat, bytes: Buffer): AudioClip;
}

/** The line that stands for `bytes` in the conversation, or undefined when it is not supported audio. */
export function attachAudio(name: string, bytes: Buffer, target: AttachTarget): string | undefined {
  const format = detectAudioFormat(bytes);
  if (!format) return undefined;
  if (bytes.length > target.maxBytes) return tooLargeLine(name, bytes.length, target.maxBytes);
  return clipLine(target.addClip(format, bytes), name, bytes.length);
}

/** Like {@link attachAudio}, for the file at `path`. A file that is too large is not read. */
export async function attachAudioFile(path: string, target: AttachTarget): Promise<string | undefined> {
  if (!hasAudioFileName(path)) return undefined;
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile()) return undefined;
  if (file.size > target.maxBytes) return tooLargeLine(basename(path), file.size, target.maxBytes);
  return attachAudio(basename(path), await readFile(path), target);
}
