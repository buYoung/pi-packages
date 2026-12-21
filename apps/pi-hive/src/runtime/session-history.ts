import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Mask } from "./masking.ts";
import { inside } from "./tools.ts";

export interface HistoryStep {
  tool?: string;
  label: string;
  body: string;
}

export interface HistoryTarget {
  file?: string;
  cwd: string;
  active: boolean;
  fork?: boolean;
  requireForkMarker?: boolean;
}

const MAX_CACHED_FILES = 16;

// Only conversation content and tool events confined to this session directory are shown.
// A forked worker session can contain a copy of its parent's transcript before hive-worker-start.
export class SessionHistory {
  private readonly directory: string;
  private readonly mask: Mask;
  private readonly stateRoot?: string;
  private readonly cache = new Map<string, { stamp: string; steps: readonly HistoryStep[] }>();

  constructor(directory: string, mask: Mask, stateRoot?: string) {
    this.directory = directory;
    this.mask = mask;
    this.stateRoot = stateRoot;
  }

  read(target: HistoryTarget): readonly HistoryStep[] {
    const path = target.file;
    if (!path || dirname(path) !== this.directory || !path.endsWith(".jsonl")) return [];
    const dir = lstatSync(this.directory, { throwIfNoEntry: false });
    if (!dir?.isDirectory()) return [];
    const realDir = realpathSync(this.directory);
    if (this.stateRoot !== undefined) {
      const root = lstatSync(this.stateRoot, { throwIfNoEntry: false });
      if (!root?.isDirectory()) return [];
      const realRoot = realpathSync(this.stateRoot);
      if (realDir === realRoot || !inside(realRoot, realDir)) return [];
    }
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file?.isFile() || file.nlink !== 1 || realpathSync(path) !== join(realDir, basename(path))) {
      return [];
    }
    const stamp = JSON.stringify([
      path,
      file.ino,
      file.size,
      file.mtimeMs,
      target.active,
      Boolean(target.fork),
      Boolean(target.requireForkMarker),
    ]);
    const cached = this.cache.get(path);
    if (cached && cached.stamp === stamp) return cached.steps;
    const session = SessionManager.open(path, this.directory, target.cwd);
    const branch = session.getBranch();
    const marker = branch.findIndex(
      (entry) =>
        entry.type === "custom" && entry.customType === "hive-worker-start" && entry.data === session.getSessionId(),
    );
    if (marker < 0 && target.fork && target.requireForkMarker) return [];
    const steps: HistoryStep[] = [];
    const pending = new Map<string, HistoryStep>();
    for (const entry of branch.slice(marker + 1)) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "toolResult") {
        const step = pending.get(message.toolCallId);
        if (!step) continue;
        step.label = message.toolName + (message.isError ? " · failed" : "");
        const result = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        step.body += `\n${result}`;
        pending.delete(message.toolCallId);
      } else if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type === "toolCall") {
            const step: HistoryStep = {
              tool: part.name,
              label: `${part.name} · pending`,
              body: JSON.stringify(part.arguments, null, 2),
            };
            pending.set(part.id, step);
            steps.push(step);
          } else if (part.type === "text" && part.text.trim()) {
            steps.push({ label: "Report", body: part.text });
          }
        }
      } else if (message.role === "user") {
        const body =
          typeof message.content === "string"
            ? message.content
            : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        steps.push({ label: steps.length ? "Inbox" : "Assignment", body });
      }
    }
    if (!target.active) {
      for (const step of pending.values()) step.label = step.label.replace(/ · pending$/, " · interrupted");
    }
    const masked = this.mask.json(steps);
    if (this.cache.has(path)) this.cache.delete(path);
    this.cache.set(path, { stamp, steps: masked });
    while (this.cache.size > MAX_CACHED_FILES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return masked;
  }
}
