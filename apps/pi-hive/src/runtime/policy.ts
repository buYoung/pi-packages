import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { asksUser, delegates, queryOperations } from "./delegation.ts";
import type { Access } from "./tools.ts";

// These are implemented by Hive itself, not grants from other extensions.
const internal = new Set([
  "boost_start",
  "boost_run",
  "teamwork_run",
  "swarm_start",
  "swarm_run",
  "swarm_wait",
  "post_message",
  "read_board",
  "dispatch_workers",
  "invoke_subagent",
  "manage_subagents",
  "send_message",
  "tool_search",
  "codemode",
]);
export const fileTools = new Set(["read", "grep", "find", "ls", "edit", "write"]);
const web = new Set([
  "web_search",
  "fetch_content",
  "source_check",
  "get_search_content",
  "ollama_web_search",
  "ollama_web_fetch",
]);

export function readOnly(tool: ToolInfo) {
  return (
    (tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true) ||
    web.has(tool.name) ||
    !!queryOperations(tool.name) ||
    ["subagent_agents", "subagent_status"].includes(tool.name)
  );
}

export function unavailable(tool: ToolInfo, args?: Record<string, unknown>) {
  const { name, exposure } = tool;
  return (
    exposure === "hidden" ||
    exposure === "model-only" ||
    internal.has(name) ||
    asksUser(name, tool, args) ||
    delegates(name, tool, args)
  );
}

export function packageAllowed(tool: ToolInfo, access: Access, owns: boolean) {
  // These reach a shell or own jobs and UI in the parent session. Never turn
  // the generic package path into an alternative to a restricted shell.
  if (["powershell", "background_exec", "background_job"].includes(tool.name)) return false;
  if (tool.name === "image_gen") return access === "write" || (access === "files" && owns);
  return readOnly(tool) || (access === "write" && !owns);
}

// Searchable tools stay local to the worker. They must not be activated on the parent.
export function deferred(tool: ToolInfo, active?: readonly string[]) {
  return (tool.exposure === "deferred" || tool.exposure === "codemode") && !active?.includes(tool.name);
}

// Package replacement or a reconnection can change a tool between declaration and use.
export function sameRegistration(previous: ToolInfo, current: ToolInfo) {
  return (
    previous.sourceInfo?.path === current.sourceInfo?.path &&
    previous.exposure === current.exposure &&
    previous.annotations?.readOnlyHint === current.annotations?.readOnlyHint &&
    previous.annotations?.destructiveHint === current.annotations?.destructiveHint &&
    previous.parameters === current.parameters
  );
}
