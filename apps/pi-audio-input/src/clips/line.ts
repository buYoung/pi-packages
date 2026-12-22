import { formatSize } from "@earendil-works/pi-coding-agent";
import type { AudioFormat } from "./format.ts";

/**
 * Pi messages hold only text and images, so a line of text stands for each clip in the conversation. The audio joins
 * the request where that line is.
 */
const CLIP_LINE = /^\[Audio #([0-9a-f]{16}) .*\]$/gm;

export function clipLine(clip: { id: string; format: AudioFormat }, name: string, sizeBytes: number): string {
  return `[Audio #${clip.id} ${name.replace(/\s+/g, " ")} (${clip.format}, ${formatSize(sizeBytes)})]`;
}

/** Takes the place of a clip that is too large to attach. */
export function tooLargeLine(name: string, sizeBytes: number, maxBytes: number): string {
  return `[Audio ${name} not attached: ${formatSize(sizeBytes)} is over the model's ${formatSize(maxBytes)} limit]`;
}

/** `line` for a request that has no room for its clip. */
export function notSentLine(line: string): string {
  return `${line.slice(0, -1)}, not sent: the request is too large]`;
}

export interface ClipLineMatch {
  id: string;
  start: number;
  end: number;
}

export function findClipLines(text: string): ClipLineMatch[] {
  return Array.from(text.matchAll(CLIP_LINE), (match) => ({
    id: match[1],
    start: match.index,
    end: match.index + match[0].length,
  }));
}
