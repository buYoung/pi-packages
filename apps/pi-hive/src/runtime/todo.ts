import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  type ExtensionToolContext,
  getAgentDir,
  SettingsManager,
  type ToolInfo,
  wrapRegisteredTool,
} from "@earendil-works/pi-coding-agent";
import type { WorkerCall } from "./model.ts";

// These two extensions store the entire plan in the calling session. Calling
// the parent's instance can overwrite another worker's (or the user's) plan.
export function localTodo(tool: ToolInfo) {
  return (
    tool.name === "todo" &&
    /\/(?:@capdiem\/pi-todo\/index\.min\.js|@juicesharp\/rpiv-todo\/index\.ts)$/.test(
      tool.sourceInfo?.path?.replaceAll("\\", "/") ?? "",
    )
  );
}

// Load only the selected session-local planner, with no UI, other extensions,
// commands or nested executors. Both planners restore from tool-result details.
export async function runTodo(
  host: ExtensionToolContext,
  path: string,
  call: WorkerCall,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { session, id, mask } = call;
  const cwd = session.getCwd();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: session.getSessionDir() ?? getAgentDir(),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [path],
  });
  await loader.reload();
  const { extensions, runtime, errors } = loader.getExtensions();
  const registered = extensions[0]?.tools.get("todo");
  if (errors.length || extensions.length !== 1 || !registered || extensions[0]?.path !== path)
    throw new Error("Could not load the worker's task list.");
  const runner = new ExtensionRunner(extensions, runtime, cwd, session, host.modelRegistry);
  runtime.appendEntry = (type, data) => session.appendCustomEntry(type, mask.json(data));
  try {
    await runner.emit({ type: "session_start", reason: "resume" });
    signal.throwIfAborted();
    const tool = wrapRegisteredTool(registered, runner);
    const input = validateToolArguments(tool, {
      type: "toolCall",
      id,
      name: "todo",
      arguments: (tool.prepareArguments?.(args) ?? args) as JsonObject,
    });
    const result = await tool.execute(id, input, signal);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (result.isError) throw new Error(text);
    call.details = result.details as WorkerCall["details"];
    return text;
  } finally {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    runner.invalidate();
  }
}
