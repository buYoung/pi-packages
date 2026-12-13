import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Mask } from "../runtime/masking.ts";
import type { Member } from "./board.ts";

interface Step {
  tool?: string;
  label: string;
  body: string;
}

// Only public conversation content and tool events belonging to this worker are shown.
// A fork may contain a copy of its parent's entire transcript.
export class History {
  private stamp = "";
  private steps: Step[] = [];
  private directory: string;
  private mask: Mask;
  constructor(directory: string, mask: Mask) {
    this.directory = directory;
    this.mask = mask;
  }

  read(actor: Member) {
    const path = actor.file;
    if (!path || dirname(path) !== this.directory || !path.endsWith(".jsonl")) return [];
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      !file?.isFile() ||
      file.nlink !== 1 ||
      realpathSync(path) !== join(realpathSync(this.directory), basename(path))
    )
      return [];
    const stamp = JSON.stringify([path, file.ino, file.size, file.mtimeMs, actor.status]);
    if (stamp === this.stamp) return this.steps;
    const session = SessionManager.open(path, this.directory, actor.cwd);
    const branch = session.getBranch();
    const marker = branch.findIndex(
      (entry) =>
        entry.type === "custom" && entry.customType === "hive-worker-start" && entry.data === session.getSessionId(),
    );
    if (marker < 0 && actor.fork) return [];
    const steps: Step[] = [];
    const pending = new Map<string, Step>();
    for (const entry of branch.slice(marker + 1)) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "toolResult") {
        const step = pending.get(message.toolCallId);
        if (!step) continue;
        step.label = message.toolName + (message.isError ? " · failed" : "");
        const result = message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
        step.body += `\n${result}`;
        pending.delete(message.toolCallId);
      } else if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type === "toolCall") {
            const step = {
              tool: part.name,
              label: `${part.name} · pending`,
              body: JSON.stringify(part.arguments, null, 2),
            };
            pending.set(part.id, step);
            steps.push(step);
          } else if (part.type === "text" && part.text.trim()) steps.push({ label: "Report", body: part.text });
        }
      } else if (message.role === "user") {
        const body =
          typeof message.content === "string"
            ? message.content
            : message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
        steps.push({ label: steps.length ? "Inbox" : "Assignment", body });
      }
    }
    if (actor.status !== "working")
      for (const step of pending.values()) step.label = step.label.replace(/ · pending$/, " · interrupted");
    this.steps = this.mask.json(steps);
    this.stamp = stamp;
    return this.steps;
  }
}
