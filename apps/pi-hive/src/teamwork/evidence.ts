import { resolve } from "node:path";
import type { Mask } from "../runtime/masking.ts";
import { isMcp } from "../runtime/mcp.ts";
import type { Action } from "../runtime/model.ts";
import { fileIn } from "../runtime/ownership.ts";
import { covers, fileVersion, readPage, type Span } from "../runtime/read-evidence.ts";
import { string } from "../runtime/values.ts";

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
  private readonly firstWrite = new Map<string, number>();
  private readonly unchecked = new Set<string>();
  private searched = false;
  private invalid = false;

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
      run: async (input, signal, masked) => {
        const reading = action.name === "read";
        const writing = action.name === "write" || action.name === "edit";
        const path = reading || writing ? resolve(cwd, string(input.path, "path")) : undefined;
        if (writing && path) fileIn(cwd, path);
        const before = reading && path ? fileVersion(path) : undefined;
        const result = await action.run(input, signal, masked);
        if (action.name === "bash") {
          const command = string(input.command, "command").trim();
          this.commands.push(command);
          if (typeof result === "string" && /declaration uses ['`]?sorry\b|unsolved goals/i.test(result))
            this.unchecked.add(command);
        }
        if (isMcp(action.name) || ["grep", "find", "fetch_content", "web_search"].includes(action.name))
          this.searched = true;
        if (path) {
          const version = fileVersion(path);
          if (!version) this.invalid = true;
          else if (writing) {
            this.reads.delete(path);
            this.writes.set(path, version);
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
            const item = this.reads.get(path) ?? { version, spans: [] };
            if (before !== version || item.version !== version) this.invalid = true;
            if (span) {
              item.spans.push(span);
              item.spans.sort((a, b) => a.first - b.first);
              this.reads.set(path, item);
            }
          }
        }
        return result;
      },
    };
  }
}
