import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCallEvent, ToolInfo } from "@earendil-works/pi-coding-agent";

function identifier(name: string) {
  return name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
}

// Pi has no interactive annotation. Check the package, tool and declared purpose,
// not just the current name of the upstream questionnaire.
function questionName(name: string) {
  const id = identifier(name);
  return (
    /(?:^|_)(?:(?:ask|prompt|interview|question|consult)_(?:the_)?(?:user|human)|(?:user|human)_(?:input|feedback|question|prompt|choice|confirmation|clarification)|ask_question|elicit(?:ation)?|contact_supervisor)(?:_|$)/.test(
      id,
    ) ||
    /^(?:ask|question|questionnaire|clarify|request_clarification|request_input|prompt_for_input)$/.test(
      identifier(name.split("__").at(-1) ?? name),
    )
  );
}

function operation(input?: Record<string, unknown>) {
  const value = input?.op ?? input?.action ?? input?.operation;
  return typeof value === "string" ? value : "";
}

export function asksUser(name: string, tool?: ToolInfo, input?: Record<string, unknown>) {
  return (
    name === "pi_codex_memory_note" ||
    questionName(name) ||
    questionName(operation(input)) ||
    /rpiv-ask-user-question/.test(tool?.sourceInfo?.path ?? "") ||
    /rpiv-ask-user-question/.test(tool?.sourceInfo?.source ?? "") ||
    /\b(?:(?:ask|prompt|interview) (?:the )?(?:user|human)|(?:request|get|collect|solicit) (?:input|feedback|clarification|a response) from (?:the )?(?:user|human))\b/i.test(
      tool?.description ?? "",
    )
  );
}

const queries = new Map([
  ["subagent_schedule", ["list", "show", "history"]],
  ["subagent_mission", ["list", "show"]],
  ["subagent_lane", ["status"]],
  ["subagent_watchdog", ["status"]],
  ["subagent_inspector", ["status"]],
  ["subagent_project", ["status"]],
  ["subagent_child_command", ["status"]],
]);

export function queryOperations(name: string) {
  return queries.get(name);
}

export function delegates(name: string, tool?: ToolInfo, input?: Record<string, unknown>) {
  const ops = queries.get(name);
  if (ops) return !!input && (typeof input.op !== "string" || !ops.includes(input.op));
  if (name === "subagent_status" || name === "subagent_agents") return false;
  const id = identifier(name);
  const op = operation(input);
  if (op && delegates(op)) return true;
  const owner = tool?.sourceInfo?.path ?? "";
  if (/(?:^|[/\\])pi-subagents[/\\]/.test(owner) || tool?.namespace?.name === "subagents") return true;
  return (
    /^(?:sub_?agents?(?:_|$)|devin_sidekick$|contact_supervisor$)/.test(id) ||
    /(?:^|_)(?:delegate|dispatch_workers|(?:spawn|launch|start|run|invoke|resume|steer|dispatch)_(?:sub_?)?(?:agents?|workers?|swarm)|(?:agents?|sub_?agents?)_(?:launch|spawn|run|start|resume|steer)|sub_?agent$|devin_sidekick|codex_reply|codex_codex|claude_claude)(?:_|$)/.test(
      id,
    ) ||
    /\b(?:spawn|launch|dispatch|start|delegate (?:to|work to)) (?:a |an |new |other |child |external )*(?:sub[- ]?)?agents?\b/i.test(
      tool?.description ?? "",
    )
  );
}

// A worker's chain can outlive a Swarm board call. Keep it separate from other
// requests in the same Pi session, including concurrently running parent tools.
type Permit = (name: string, input: Record<string, unknown>) => boolean;
const grants = new AsyncLocalStorage<{ name: string; used: boolean; nested?: Permit }>();

export function workerCall<T>(name: string, run: () => Promise<T>, nested?: Permit) {
  return grants.run({ name, used: false, nested }, run);
}

export function blocksDelegation(event: ToolCallEvent) {
  const grant = grants.getStore();
  if (!grant || !event.parentToolCallId) return false;
  if (grant.used) return !grant.nested?.(event.toolName, event.input);
  grant.used = true;
  return (
    grant.name !== event.toolName ||
    asksUser(event.toolName, undefined, event.input) ||
    delegates(event.toolName, undefined, event.input)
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
