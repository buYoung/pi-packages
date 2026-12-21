import { resolve } from "node:path";
import { hasMarker, type Mask } from "../runtime/masking.ts";
import { isMcp } from "../runtime/mcp.ts";
import type { Action } from "../runtime/model.ts";
import { fileIn } from "../runtime/ownership.ts";
import { covers, fileVersion, readPage, type Span } from "../runtime/read-evidence.ts";
import { string } from "../runtime/values.ts";

const readOnlyProbes = new Set(["read", "grep", "find", "ls", "web_search", "fetch_content"]);

export function incomplete(value: string) {
  return /^\s*(?:[[*#>_\x60]+\s*)?(?:status\s*:\s*)?(?:blocked|paused|failed|unverified|not verified|incomplete)\b/i.test(
    value,
  );
}

// A successful shell exit alone is not evidence of a check.
export function checkCommand(command: string) {
  return (
    !!command.trim() &&
    !/^(?:[.:#]|(?:\S*\/)?(?:true|false|echo|printf|noop|pwd|sleep|exit|return))(?=[;&|\s]|$)/i.test(command.trim()) &&
    !/\|\|\s*(?:true|:|exit\s+0)\s*$/.test(command)
  );
}

interface FileRead {
  version: string;
  spans: Span[];
}

// Only successful calls from the current assignment contribute evidence. Keep
// file identities and ranges, never a second copy of the source text.
export class Evidence {
  readonly writes = new Map<string, string>();
  readonly reads = new Map<string, FileRead>();
  readonly commands: string[] = [];
  readonly incompleteProofs = new Set<string>();
  readonly probeFailures: string[] = [];
  private readonly failedWrites = new Set<string>();
  private readonly failedCommands = new Set<string | undefined>();
  private readonly failedControl = new Set<string>();
  private readonly firstWrite = new Map<string, number>();
  private readonly unchecked = new Set<string>();
  private hasAdHocBashFailure = false;
  private hasMaskedBashFailure = false;
  private searched = false;
  private invalid = false;

  get hasBlockingFailure() {
    return (
      this.failedWrites.size > 0 ||
      this.failedCommands.size > 0 ||
      this.hasAdHocBashFailure ||
      this.hasMaskedBashFailure ||
      this.failedControl.size > 0
    );
  }

  get hasFailedCommand() {
    return this.failedCommands.size > 0 || this.hasAdHocBashFailure || this.hasMaskedBashFailure;
  }

  // Classify tool failures so non-fatal read-only probes do not abort completed work,
  // while unrecovered writes, commands, and control failures stay blocking.
  failedCall(name: string, args: Record<string, unknown>, cwd: string) {
    if (name === "edit" || name === "write") {
      const target = typeof args.path === "string" && args.path.trim() ? resolve(cwd, args.path) : "";
      this.failedWrites.add(target);
    } else if (name === "bash") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command && hasMarker(command)) {
        this.hasMaskedBashFailure = true;
      } else if (command && !checkCommand(command)) {
        this.hasAdHocBashFailure = true;
      } else {
        this.failedCommands.add(command || undefined);
      }
    } else if (readOnlyProbes.has(name) || isMcp(name)) {
      this.probeFailures.push(name);
    } else {
      this.failedControl.add(name);
    }
  }

  get inspected() {
    return !this.invalid && (this.reads.size > 0 || this.searched || this.commands.some(checkCommand));
  }

  examined(paths: string[]) {
    if (!paths.length) return this.inspected;
    return !this.invalid && (this.commands.some(checkCommand) || paths.some((path) => this.covered(path)));
  }

  produced(path: string) {
    return !this.invalid && this.writes.has(path) && this.writes.get(path) === fileVersion(path);
  }

  beforeWriting(path: string) {
    return this.commands.slice(0, this.firstWrite.get(path) ?? 0);
  }

  verifiedCommands() {
    return this.commands.filter((command) => !this.unchecked.has(command));
  }

  current() {
    return !this.invalid && [...this.writes].every(([path, version]) => fileVersion(path) === version);
  }

  covered(path: string, first = 1, last = Infinity) {
    const item = this.reads.get(path);
    return !this.invalid && !!item && item.version === fileVersion(path) && covers(item.spans, { first, last }, path);
  }

  observe(action: Action, cwd: string, mask: Mask): Action {
    return {
      ...action,
      run: async (input, signal, masked, maskedReason, onOutput) => {
        const reading = action.name === "read";
        const writing = action.name === "write" || action.name === "edit";
        const pendingBash =
          action.name === "bash" ? (typeof input.command === "string" ? input.command.trim() : "") : undefined;
        const maskedBash = action.name === "bash" && (Boolean(masked) || (!!pendingBash && hasMarker(pendingBash)));
        const adHocBash = action.name === "bash" && !maskedBash && !!pendingBash && !checkCommand(pendingBash);
        let path: string | undefined;
        let result: unknown;
        let before: string | undefined;
        try {
          path = reading || writing ? resolve(cwd, string(input.path, "path")) : undefined;
          if (writing && path) fileIn(cwd, path);
          before = reading && path ? fileVersion(path) : undefined;
          result = await action.run(input, signal, masked, maskedReason, onOutput);
        } catch (error) {
          if (!signal.aborted) {
            if (writing) {
              this.failedWrites.add(path ?? "");
            } else if (action.name === "bash") {
              if (maskedBash) this.hasMaskedBashFailure = true;
              else if (adHocBash) this.hasAdHocBashFailure = true;
              else this.failedCommands.add(pendingBash || undefined);
            } else if (readOnlyProbes.has(action.name) || isMcp(action.name)) {
              this.probeFailures.push(action.name);
            } else {
              this.failedControl.add(action.name);
            }
          }
          throw error;
        }
        if (action.name === "bash") {
          const command = string(input.command, "command").trim();
          this.commands.push(command);
          this.failedCommands.delete(command);
          if (checkCommand(command)) {
            this.failedCommands.delete(undefined);
            this.hasAdHocBashFailure = false;
            this.hasMaskedBashFailure = false;
          }
          if (typeof result === "string" && /declaration uses ['`]?sorry\b|unsolved goals/i.test(result))
            this.unchecked.add(command);
        }
        if (isMcp(action.name) || ["grep", "find", "fetch_content", "web_search"].includes(action.name))
          this.searched = true;
        if (path) {
          const version = fileVersion(path);
          if (!version) {
            this.invalid = true;
            if (writing) this.failedWrites.add(path);
          } else if (writing) {
            this.reads.delete(path);
            this.writes.set(path, version);
            this.failedWrites.delete(path);
            if (!this.firstWrite.has(path)) this.firstWrite.set(path, this.commands.length);
            if (action.name === "write" && typeof input.content === "string") {
              if (
                (path.endsWith(".tex") && !input.content.replace(/%.*$/gm, "").trim()) ||
                (path.endsWith(".lean") && /\b(?:sorry|admit)\b/.test(input.content.replace(/--.*$/gm, "")))
              )
                this.incompleteProofs.add(path);
              else this.incompleteProofs.delete(path);
            }
          } else {
            const span = readPage(input, result, mask);
            if (before !== version) {
              this.invalid = true;
            } else {
              const existing = this.reads.get(path);
              const item = existing && existing.version === version ? existing : { version, spans: [] };
              if (span) {
                item.spans.push(span);
                item.spans.sort((a, b) => a.first - b.first);
                this.reads.set(path, item);
              } else if (existing && existing.version !== version) {
                this.reads.delete(path);
              }
            }
          }
        }
        return result;
      },
    };
  }
}
