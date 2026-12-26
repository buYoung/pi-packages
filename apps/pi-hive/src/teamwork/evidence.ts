import { resolve } from "node:path";
import { writePaths } from "../runtime/file-input.ts";
import { hasMarker, type Mask } from "../runtime/masking.ts";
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

const readOnlyBinaries = new Set([
  "cd",
  "pwd",
  "ls",
  "find",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "which",
  "type",
  "awk",
]);
const readOnlyGitSubcommands = new Set(["status", "diff", "log", "show", "ls-files", "rev-parse", "branch"]);

function splitShellSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === "`") return undefined;
    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") return undefined;
    if (ch === ">") {
      // Allow harmless stderr silencing (`2>/dev/null` or `2>&1`) only.
      const prev = i > 0 ? command[i - 1] : "";
      const rest = command.slice(i);
      if (prev === "2" && (/^>\s*\/dev\/null(?=\s|[;|&]|$)/.test(rest) || /^>&1(?=\s|[;|&]|$)/.test(rest))) {
        current += ch;
        continue;
      }
      return undefined;
    }
    if (ch === ";") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === "|") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if (prev === ">" && next === "1") {
        current += ch;
        continue;
      }
      return undefined;
    }
    current += ch;
  }
  if (quote || escaped) return undefined;
  segments.push(current.trim());
  return segments.filter(Boolean);
}

// Pure read-only shell inspection (e.g. `grep`/`sed -n`/`cat`/`ls` when host has no grep/find tools).
// Never qualifies as a verification checkCommand and never permanently wedges failedCommands on 0-match exit 1.
export function isReadOnlyShell(command: string) {
  const segments = splitShellSegments(command.trim());
  if (!segments?.length) return false;
  let hasInspector = false;
  for (const segment of segments) {
    const tokens = segment.match(/(?:'[^']*'|"[^"]*"|\S)+/g);
    if (!tokens?.length) return false;
    const rawCmd = tokens[0].replace(/^['"]|['"]$/g, "");
    const cmd = rawCmd.includes("/") ? rawCmd.slice(rawCmd.lastIndexOf("/") + 1) : rawCmd;
    if (cmd === "sed") {
      if (tokens.slice(1).some((tok) => /^-[a-zA-Z]*i|^--in-place\b/.test(tok))) return false;
      hasInspector = true;
      continue;
    }
    if (cmd === "find") {
      if (tokens.slice(1).some((tok) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(tok))) return false;
      hasInspector = true;
      continue;
    }
    if (cmd === "git") {
      let sub: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok === "-C" || tok === "-c") {
          i++;
          continue;
        }
        if (tok.startsWith("-")) continue;
        sub = tok;
        break;
      }
      if (!sub || !readOnlyGitSubcommands.has(sub)) return false;
      hasInspector = true;
      continue;
    }
    if (!readOnlyBinaries.has(cmd)) return false;
    if (cmd !== "cd") hasInspector = true;
  }
  return hasInspector;
}

// A successful shell exit alone is not evidence of a check.
export function checkCommand(command: string) {
  const trimmed = command.trim();
  return (
    !!trimmed &&
    !isReadOnlyShell(trimmed) &&
    !/^(?:[.:#]|(?:\S*\/)?(?:true|false|echo|printf|noop|pwd|sleep|exit|return))(?=[;&|\s]|$)/i.test(trimmed) &&
    !/\|\|\s*(?:true|:|exit\s+0)\s*$/.test(trimmed)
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
  private hasTrailingCommandFailure = false;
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

  // Gate 2 auditors run after Gate 1 has already passed canonical checks on an unchanged tree.
  // Exploratory bash probes are cleared once a subsequent substantive checkCommand succeeds,
  // while failed writes, control errors, masked/ad-hoc bash, or trailing failed checks still block.
  get hasBlockingAuditFailure() {
    return (
      this.failedWrites.size > 0 ||
      this.hasTrailingCommandFailure ||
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
      for (const path of writePaths(cwd, name, args)) this.failedWrites.add(path);
    } else if (name === "bash") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command && hasMarker(command)) {
        this.hasMaskedBashFailure = true;
      } else if (command && isReadOnlyShell(command)) {
        this.probeFailures.push("bash");
      } else if (command && !checkCommand(command)) {
        this.hasAdHocBashFailure = true;
      } else {
        this.failedCommands.add(command || undefined);
        this.hasTrailingCommandFailure = true;
      }
    } else if (readOnlyProbes.has(name)) {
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
      run: async (input, signal, masked, maskedReason, onOutput, owner) => {
        const reading = action.name === "read";
        const writing = action.name === "write" || action.name === "edit";
        const pendingBash =
          action.name === "bash" ? (typeof input.command === "string" ? input.command.trim() : "") : undefined;
        const maskedBash = action.name === "bash" && (Boolean(masked) || (!!pendingBash && hasMarker(pendingBash)));
        const readOnlyBash = action.name === "bash" && !maskedBash && !!pendingBash && isReadOnlyShell(pendingBash);
        const adHocBash =
          action.name === "bash" && !maskedBash && !readOnlyBash && !!pendingBash && !checkCommand(pendingBash);
        const targets = writing ? writePaths(cwd, action.name, input) : [];
        let readPath: string | undefined;
        let result: unknown;
        let before: string | undefined;
        try {
          readPath = reading ? resolve(cwd, string(input.path, "path")) : undefined;
          for (const target of targets) fileIn(cwd, target);
          before = readPath ? fileVersion(readPath) : undefined;
          result = await action.run(input, signal, masked, maskedReason, onOutput, owner);
        } catch (error) {
          if (!signal.aborted) {
            if (writing) {
              for (const target of targets) this.failedWrites.add(target);
            } else if (action.name === "bash") {
              if (maskedBash) this.hasMaskedBashFailure = true;
              else if (readOnlyBash) this.probeFailures.push("bash");
              else if (adHocBash) this.hasAdHocBashFailure = true;
              else {
                this.failedCommands.add(pendingBash || undefined);
                this.hasTrailingCommandFailure = true;
              }
            } else if (readOnlyProbes.has(action.name) || action.probe) {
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
            this.hasTrailingCommandFailure = false;
          }
          if (typeof result === "string" && /declaration uses ['`]?sorry\b|unsolved goals/i.test(result))
            this.unchecked.add(command);
        }
        if (action.probe || ["grep", "find", "fetch_content", "web_search"].includes(action.name)) this.searched = true;
        for (const path of readPath ? [readPath] : targets) {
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
