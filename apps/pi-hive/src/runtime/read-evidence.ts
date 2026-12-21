import { statSync } from "node:fs";
import type { Mask } from "./masking.ts";
import { bounded } from "./values.ts";

export function fileVersion(path: string) {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}` : undefined;
}

export type Span = { end?: number; first: number; last: number; lineBytes?: number[]; truncated?: boolean };

// A successful read may still return only one page, or a notice instead of a long line.
export function readPage(input: Record<string, unknown>, result: unknown, mask: Mask): Span | undefined {
  if (typeof result !== "string" || /^\[Line \d+ is .+exceeds .* limit\.|^\[image\]/.test(result)) return;
  const first = Number(input.offset ?? 1);
  const limit = Number(input.limit ?? Infinity);
  if (!Number.isSafeInteger(first) || first < 1 || (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)))
    return;
  const text = mask.text(result, String(input.path));
  const more = /\n\n\[(?:Showing lines [^\n]+|\d+ more lines in file)\. Use offset=(\d+) to continue\.\]$/.exec(result);
  const body = more ? result.slice(0, more.index) : result;
  const lines = body.split("\n");
  const capped = bounded(text);
  if (capped !== text) {
    // Credit only complete lines strictly inside the visible head delivered by bounded(text).
    const markerIndex = capped.indexOf("\n[...omitted...]\n");
    if (markerIndex <= 0) return;
    const maskedMore = /\n\n\[(?:Showing lines [^\n]+|\d+ more lines in file)\. Use offset=(\d+) to continue\.\]$/.exec(
      text,
    );
    const maskedBody = maskedMore ? text.slice(0, maskedMore.index) : text;
    const maskedLines = maskedBody.split("\n");
    if (maskedLines.length !== lines.length) return;
    const maxLines = Math.min(lines.length, limit);
    let pos = 0;
    let visibleCount = 0;
    for (let i = 0; i < maxLines; i++) {
      const endPos = pos + maskedLines[i].length;
      if (endPos > markerIndex) break;
      visibleCount++;
      pos = endPos + 1;
    }
    const maxLast = more ? Number(more[1]) - 1 : Infinity;
    const visibleLast = Math.min(maxLast, first + visibleCount - 1);
    if (visibleCount === 0 || visibleLast < first) return;
    const credited = visibleLast - first + 1;
    return {
      first,
      last: visibleLast,
      lineBytes: lines.slice(0, credited).map((line) => Buffer.byteLength(line)),
      truncated: true,
    };
  }
  const end = more ? undefined : first + lines.length - 1 - (lines.length > 1 && !lines.at(-1) ? 1 : 0);
  if (!more && lines.length < limit) return { first, last: Infinity, end };
  const last = Math.min(more ? Number(more[1]) - 1 : Infinity, first + Math.min(lines.length, limit) - 1);
  return { first, last, end, lineBytes: lines.map((line) => Buffer.byteLength(line)) };
}

export function covers(reads: Span[] = [], required: Span, path?: string) {
  let next = required.first;
  let bytes = 0;
  for (const read of reads) {
    if (read.first > next) return false;
    if (read.last >= required.last) return true;
    if (read.last < next) continue;
    // Count only the part not already covered by an overlapping page.
    if (!read.lineBytes) return false;
    for (; next <= read.last; next++) bytes += read.lineBytes[next - read.first] + (next === 1 ? 0 : 1);
  }
  // A numeric limit may land exactly at EOF. Compare the union of the pages
  // with the byte size without reading any additional file contents.
  return (
    !!path &&
    required.first === 1 &&
    required.last === Infinity &&
    next > 1 &&
    statSync(path, { throwIfNoEntry: false })?.size === bytes
  );
}
