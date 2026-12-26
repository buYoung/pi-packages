import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";

// Each worker action grants one Pi call, not a proxy for further calls. Scope the
// grant to its async chain: Swarm workers can outlive their issuing board call.
const grants = new AsyncLocalStorage<{ name: string; used: boolean }>();

export function workerCall<T>(name: string, run: () => Promise<T>) {
  return grants.run({ name, used: false }, run);
}

export function blocksDelegation(event: ToolCallEvent) {
  const grant = grants.getStore();
  if (!grant || !event.parentToolCallId) return false;
  if (grant.used || event.toolName !== grant.name) return true;
  grant.used = true;
  return false;
}

// An MCP server's read-only hint is not permission to dispatch another agent.
export function delegates(name: string) {
  const words = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return /(?:^|[^a-z0-9])(?:sub_?agents?|agents?|delegate|dispatch|(?:spawn|launch|start|run|invoke)_workers?|swarm|hive|boost|teamwork|devin|sidekick|codex|claude|codemode|background_exec)(?:$|[^a-z0-9])/.test(
    words,
  );
}

// Reject explicit agent launches, including common wrappers and compound
// commands. This is not a sandbox for arbitrary scripts or shell expansion.
export function launchesAgent(command: string) {
  const executable =
    /^(?:pi|pi-subagents?|pi-coding-agent|claude(?:-code)?|codex|devin|gemini|opencode|aider|cursor-agent|agent|copilot|subagent)(?:@[^/]*)?$/i;
  const wrapper =
    /^(?:env|command|exec|time|nice|nohup|sudo|xargs|npx|pnpx|npm|pnpm|yarn|bunx?|dlx|run|uvx|node|deno|bash|sh|zsh|eval|then|do|if|while|else|!)$/;
  for (const part of command.replaceAll("\\\n", "").split(/[;&|()\n`{}]/)) {
    const words = part
      .replace(/["'\\]/g, "")
      .trim()
      .split(/\s+/);
    for (const [index, word] of words.entries()) {
      if (!word || word.startsWith("-") || /^\w+=/.test(word)) continue;
      const name = word.slice(word.lastIndexOf("/") + 1);
      if (executable.test(name)) return true;
      if (name === "herdr" && words[index + 1] === "agent" && /^(?:start|prompt)$/.test(words[index + 2] ?? ""))
        return true;
      if (!wrapper.test(name)) break;
    }
  }
  return false;
}
