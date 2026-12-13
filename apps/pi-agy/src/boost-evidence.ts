import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { builtin, type Mask } from "./runtime/masking.ts";
import type { Action } from "./runtime/model.ts";
import { bounded } from "./runtime/values.ts";

function revision(path: string) {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}` : undefined;
}

type Span = { first: number; last: number; lineBytes?: number[] };
type Evidence = Map<string, Span[]>;
const whole = { first: 1, last: Infinity };

function source(name: string, input: Record<string, unknown>, cwd: string) {
  if (name === "read" && typeof input.path === "string") return resolve(cwd, input.path);
  if (!["fetch_content", "web_search", "grep", "find"].includes(name)) return;
  const args = name === "grep" || name === "find" ? { ...input, path: resolve(cwd, String(input.path ?? ".")) } : input;
  // A narrowed search or a different fetch mode is not the same evidence.
  return JSON.stringify([
    name,
    Object.keys(args)
      .sort()
      .map((key) => [key, args[key]]),
  ]);
}

// A successful read may still return only one page, or a notice instead of a long line.
function page(input: Record<string, unknown>, result: unknown, mask: Mask): Span | undefined {
  if (typeof result !== "string" || /^\[Line \d+ is .+exceeds .* limit\.|^\[image\]/.test(result)) return;
  const first = Number(input.offset ?? 1);
  const limit = Number(input.limit ?? Infinity);
  if (!Number.isSafeInteger(first) || first < 1 || (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)))
    return;
  const text = mask.text(result, String(input.path));
  if (bounded(text) !== text) return;
  const more = /\n\n\[(?:Showing lines [^\n]+|\d+ more lines in file)\. Use offset=(\d+) to continue\.\]$/.exec(result);
  const body = more ? result.slice(0, more.index) : result;
  const lines = body.split("\n");
  if (!more && lines.length < limit) return { first, last: Infinity };
  const last = Math.min(more ? Number(more[1]) - 1 : Infinity, first + Math.min(lines.length, limit) - 1);
  return { first, last, lineBytes: lines.map((line) => Buffer.byteLength(line)) };
}

function add(evidence: Evidence, key: string, span: Span) {
  const ranges = evidence.get(key) ?? [];
  ranges.push(span);
  ranges.sort((a, b) => a.first - b.first);
  evidence.set(key, ranges);
}

function covers(reads: Span[] = [], required: Span, path?: string) {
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

// Only successful host calls count. Never accept a worker's own list of changes as proof.
export class BoostEvidence {
  private cwd: string;
  private mask: Mask;
  private changed = new Map<string, string>();
  private failed = new Set<string>();
  private sources: Evidence = new Map();
  private checked: Evidence = new Map();
  private versions = new Map<string, string | undefined>();
  private unstable = false;
  private checks: Set<string>;
  // Unavailable commands have no approved identity; only a successful permitted check can resolve them.
  private failedChecks = new Set<string | undefined>();

  constructor(cwd: string, mask: Mask = builtin, checks: string[] = []) {
    this.cwd = cwd;
    this.mask = mask;
    this.checks = new Set(checks);
  }

  // Invalid arguments and unavailable tools fail before Action.run is called.
  failedCall(name: string, args: Record<string, unknown>) {
    if (name === "edit" || name === "write") {
      this.failed.add(typeof args.path === "string" ? resolve(this.cwd, args.path) : "");
    } else if (name === "bash") {
      const cmd = args.command;
      this.failedChecks.add(typeof cmd === "string" && this.checks.has(cmd) ? cmd : undefined);
    }
  }

  observe(actions: Action[], verify = false): Action[] {
    if (verify) this.checked.clear();
    return actions.map((action) => ({
      ...action,
      run: async (input, signal, masked) => {
        const mutation = action.name === "edit" || action.name === "write";
        const path = mutation ? resolve(this.cwd, String(input.path)) : undefined;
        if (path) this.failed.add(path);
        const key = source(action.name, input, this.cwd);
        const file = action.name === "read" ? key : undefined;
        const before = file ? revision(file) : undefined;
        const result = await action.run(input, signal, masked);
        if (action.name === "bash") {
          this.failedChecks.delete(undefined);
          this.failedChecks.delete(String(input.command));
        } else if (path) {
          const saved = revision(path);
          if (saved) {
            this.changed.set(path, saved);
            this.failed.delete(path);
          }
        } else if (key) {
          if (file) {
            const after = revision(file);
            if (before !== after || (this.versions.has(file) && this.versions.get(file) !== after))
              this.unstable = true;
            this.versions.set(file, after);
            if (verify && this.changed.has(file) && (before !== after || after !== this.changed.get(file)))
              return result;
          }
          const span = action.name === "read" ? page(input, result, this.mask) : whole;
          if (span) add(verify ? this.checked : this.sources, key, span);
          else if (verify) throw new Error("No complete page was available. Retry with a smaller positive line limit.");
          else add(this.sources, key, whole);
        }
        return result;
      },
    }));
  }

  instructions(coding: boolean) {
    const sources = [...(coding ? this.changed : this.sources).keys()].map((key) =>
      key.startsWith("[") ? key : relative(this.cwd, key),
    );
    const goal = coding
      ? "Read every changed file in full in its final state."
      : "Recheck every source and all inspected ranges independently with the same tools.";
    return `Only within the user-authorized scope: ${goal} Sources: ${JSON.stringify(sources)}. Use consecutive read pages for large files; omit limit on the final page. Never certify an unseen change or missing evidence.`;
  }

  objection(coding: boolean) {
    if (!coding) {
      if (this.unstable || [...this.versions].some(([path, version]) => revision(path) !== version))
        return "An investigation source changed during verification.";
      if (
        !this.sources.size ||
        [...this.sources].some(([key, spans]) =>
          spans.some((span) => !covers(this.checked.get(key), span, key.startsWith("[") ? undefined : key)),
        )
      )
        return "Not all investigation sources were independently checked.";
      return;
    }
    if (this.failedChecks.size) return "A verification command failed or was denied.";
    if (this.failed.size) return "A requested file change failed or was denied.";
    if (!this.changed.size) return "No successful file change was observed.";
    for (const [path, version] of this.changed) {
      if (!covers(this.checked.get(path), whole, path) || revision(path) !== version)
        return "Not all changed files were verified in their final state.";
    }
  }
}
