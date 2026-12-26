import { relative, resolve } from "node:path";
import { writePaths } from "./runtime/file-input.ts";
import { builtin, type Mask } from "./runtime/masking.ts";
import type { Action } from "./runtime/model.ts";
import { covers, readPage as page, fileVersion as revision, type Span } from "./runtime/read-evidence.ts";

type Evidence = Map<string, Span[]>;
const whole: Span = { first: 1, last: Infinity };

function source({ name, probe }: Action, input: Record<string, unknown>, cwd: string) {
  if (probe) {
    // Package queries may have nested filters. Keep array order, not JSON object key order.
    return JSON.stringify([name, input], (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
  }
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

function add(evidence: Evidence, key: string, span: Span) {
  const ranges = evidence.get(key) ?? [];
  ranges.push(span);
  ranges.sort((a, b) => a.first - b.first);
  evidence.set(key, ranges);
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
  // Unavailable or unapproved commands have no approved identity (`undefined`).
  private failedChecks = new Set<string | undefined>();
  // Permitted checks that passed since the last observed file mutation.
  private passedChecks = new Set<string>();
  // Monotonic counters prevent concurrent sub-worker checks from clearing newer failures or crediting stale passes.
  private writeEpoch = 0;
  private checkSeq = 0;
  private latestFailedCheckSeq = new Map<string, number>();

  constructor(cwd: string, mask: Mask = builtin, checks: string[] = []) {
    this.cwd = cwd;
    this.mask = mask;
    this.checks = new Set(checks);
  }

  // Invalid arguments and unavailable tools fail before Action.run is called.
  failedCall(name: string, args: Record<string, unknown>) {
    if (name === "edit" || name === "write") {
      for (const path of writePaths(this.cwd, name, args)) this.failed.add(path);
    } else if (name === "bash") {
      const cmd = args.command;
      if (typeof cmd === "string" && this.checks.has(cmd)) {
        this.latestFailedCheckSeq.set(cmd, ++this.checkSeq);
        this.failedChecks.add(cmd);
        this.passedChecks.delete(cmd);
      } else {
        this.failedChecks.add(undefined);
      }
    }
  }

  verification(tools: () => Action[]) {
    this.checked.clear();
    return () => this.wrap(tools(), true);
  }

  observe(actions: Action[], verify = false, writes?: Set<string>): Action[] {
    if (verify) this.checked.clear();
    return this.wrap(actions, verify, writes);
  }

  private wrap(actions: Action[], verify: boolean, writes?: Set<string>): Action[] {
    return actions.map((action) => ({
      ...action,
      run: async (input, signal, masked, maskedReason, onOutput, owner) => {
        const mutation = action.name === "edit" || action.name === "write";
        const paths = mutation ? writePaths(this.cwd, action.name, input) : [];
        if (mutation) {
          for (const path of paths) this.failed.add(path);
          this.writeEpoch++;
          this.passedChecks.clear();
        }
        const checkStartEpoch = this.writeEpoch;
        const checkStartSeq = action.name === "bash" ? ++this.checkSeq : 0;
        const permittedCmd =
          action.name === "bash" && typeof input.command === "string" && this.checks.has(input.command)
            ? input.command
            : undefined;
        if (action.name === "bash") {
          this.failedChecks.add(permittedCmd);
          if (permittedCmd !== undefined) this.passedChecks.delete(permittedCmd);
        }
        const key = source(action, input, this.cwd);
        const file = action.name === "read" ? key : undefined;
        const before = file ? revision(file) : undefined;
        let result: unknown;
        try {
          result = await action.run(input, signal, masked, maskedReason, onOutput, owner);
        } catch (error) {
          if (action.name === "bash" && permittedCmd !== undefined) {
            this.latestFailedCheckSeq.set(permittedCmd, ++this.checkSeq);
            this.failedChecks.add(permittedCmd);
            this.passedChecks.delete(permittedCmd);
          }
          throw error;
        }
        if (action.name === "bash") {
          const cmd = String(input.command);
          const latestFailure = this.latestFailedCheckSeq.get(cmd) ?? 0;
          if (checkStartSeq > latestFailure) {
            this.failedChecks.delete(cmd);
            if (this.checks.has(cmd) && checkStartEpoch === this.writeEpoch) this.passedChecks.add(cmd);
          }
        } else if (mutation) {
          for (const path of paths) {
            const saved = revision(path);
            if (saved) {
              this.changed.set(path, saved);
              writes?.add(relative(this.cwd, path));
              this.failed.delete(path);
              this.writeEpoch++;
              this.passedChecks.clear();
            }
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
          if (verify && (!span || span.truncated)) {
            throw new Error(
              span?.truncated
                ? `Read exceeded the 24 KB display limit (only lines ${span.first}-${span.last} were fully visible). Retry with offset and a smaller limit (e.g., limit: 300).`
                : "No complete page was available. Retry with a smaller positive line limit.",
            );
          }
          if (span) add(verify ? this.checked : this.sources, key, span);
          else add(this.sources, key, whole);
        }
        return result;
      },
    }));
  }

  changedFiles(): string[] {
    return [...this.changed.keys()].map((path) => relative(this.cwd, path)).sort();
  }

  allChecksPassed(): boolean {
    return (
      this.checks.size > 0 &&
      !this.hasUnresolvedCheckFailure() &&
      [...this.checks].every((cmd) => this.passedChecks.has(cmd))
    );
  }

  private hasUnresolvedCheckFailure() {
    if (!this.failedChecks.size) return false;
    for (const cmd of this.failedChecks) {
      if (cmd !== undefined) return true;
    }
    return !this.checks.size || ![...this.checks].every((cmd) => this.passedChecks.has(cmd));
  }

  instructions(coding: boolean) {
    const sources = [...(coding ? this.changed : this.sources).keys()].map((key) =>
      key.startsWith("[") ? key : relative(this.cwd, key),
    );
    const goal = coding
      ? "Read every changed file in full in its final state."
      : "Recheck every source and all inspected ranges independently with the same tools.";
    return `Only within the user-authorized scope: ${goal} Sources: ${JSON.stringify(sources)}. Use consecutive read pages (limit <= 300 for large files so no page exceeds 24 KB); omit limit on the final page. Never certify an unseen change or missing evidence.`;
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
    if (this.hasUnresolvedCheckFailure()) return "A verification command failed or was denied.";
    if (this.failed.size) return "A requested file change failed or was denied.";
    if (!this.changed.size) return "No successful file change was observed.";
    for (const [path, version] of this.changed) {
      if (!covers(this.checked.get(path), whole, path) || revision(path) !== version)
        return "Not all changed files were verified in their final state.";
    }
  }
}
