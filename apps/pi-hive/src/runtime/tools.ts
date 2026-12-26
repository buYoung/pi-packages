import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { launchesAgent, workerCall } from "./delegation.ts";
import { imageDeclaration, imageInputs } from "./images.ts";
import { diagnoseMaskedMutation, hasMarker } from "./masking.ts";
import { isMcp, readOnlyMcp } from "./mcp.ts";
import type { Action } from "./model.ts";
import { fallbackSearchTools, type SearchToolName } from "./search-tools.ts";
import { string } from "./values.ts";

export type Access = "read" | "test" | "write" | "files";

export interface ToolRegistry extends Pick<ExtensionAPI, "getAllTools"> {
  canGenerateImages?: () => boolean;
}

export function workerRegistry(pi: ExtensionAPI, imageGrant: () => boolean): ToolRegistry {
  return {
    getAllTools: () => pi.getAllTools(),
    canGenerateImages: () => imageGrant() && pi.getActiveTools().includes("image_gen"),
  };
}

// An explicit restriction can only narrow the host's tool grant.
export function forbidsShell(task: string) {
  return (
    /\b(?:no|without|(?:never|do not|don['’]t) (?:use|run|invoke|execute)) (?:any |the )?(?:bash|shell)\b/i.test(
      task,
    ) ||
    /\b(?:bash|shell)(?: commands?)? (?:is |are )?(?:forbidden|prohibited|not allowed)\b/i.test(task) ||
    /(?:셸|쉘|bash)(?:\s*명령어?)?(?:을|를|은|는)?\s*(?:(?:사용|실행)\s*)?(?:금지|없이|하지\s*(?:마|말))/i.test(task)
  );
}

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Pi replaces these spaces before resolving a tool path. Do not authorize a different file.
export function toolPath(cwd: string, input: string) {
  const target = resolve(cwd, input);
  if (/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(target))
    throw new Error("Use ordinary spaces in file paths; Pi normalizes Unicode spaces.");
  return target;
}

export function localPath(cwd: string, input: string) {
  const target = toolPath(cwd, input);
  let parent = target;
  while (!lstatSync(parent, { throwIfNoEntry: false }) && parent !== dirname(parent)) parent = dirname(parent);
  if (!inside(cwd, target) || !inside(realpathSync(cwd), realpathSync(parent)))
    throw new Error("Path is outside this worker's workspace.");
  return target;
}

function sameDir(a: string, b: string) {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

// Never construct an unguarded Pi file or shell tool for a child. The parent still
// validates each call, emits tool events and applies its approval and result hooks.
export function hostTools(
  host: ExtensionToolContext,
  access: Access,
  cwd = host.cwd,
  owns?: (path: string) => boolean,
  registry?: ToolRegistry,
): Action[] {
  const allowed = new Set(["read", "grep", "find", "ls", "web_search", "fetch_content"]);
  if (access === "test" || access === "write") allowed.add("bash");
  if (access === "write" || (access === "files" && owns)) {
    allowed.add("edit");
    allowed.add("write");
  }
  // MCP servers belong to the parent checkout, not to a worker's Git clone.
  // Only ctx.tools grants nested access. The registry supplies metadata, never a grant.
  const tools = host.tools;
  const sameCheckout = sameDir(cwd, host.cwd);
  if (registry && sameCheckout && tools.some((tool) => isMcp(tool.name)) && host.isProjectTrusted()) {
    for (const tool of registry.getAllTools()) if (readOnlyMcp(tool)) allowed.add(tool.name);
  }
  const canGenerate = () =>
    (access === "write" || (access === "files" && !!owns)) &&
    registry?.canGenerateImages?.() &&
    host.isProjectTrusted() &&
    host.tools.some((item) => item.name === "image_gen");
  if (canGenerate()) allowed.add("image_gen");
  const mapped: Action[] = tools
    .filter((tool) => allowed.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      ...(tool.name === "image_gen"
        ? imageDeclaration(tool.parameters)
        : { description: tool.description, parameters: tool.parameters }),
      async run(raw, signal, masked, maskedReason, onOutput) {
        signal.throwIfAborted();
        const args = { ...raw };
        if (isMcp(tool.name)) {
          // Reconnects and permission changes can replace a tool during a worker turn.
          const current = registry?.getAllTools().find((item) => item.name === tool.name);
          if (
            !host.isProjectTrusted() ||
            !current ||
            !readOnlyMcp(current) ||
            !host.tools.some((item) => item.name === tool.name)
          )
            throw new Error("This MCP tool is no longer available to the worker.");
        }
        if (["edit", "write", "bash", "image_gen"].includes(tool.name) && (masked || hasMarker(JSON.stringify(args))))
          throw new Error(maskedReason || diagnoseMaskedMutation(raw, args));
        if (tool.name === "image_gen") {
          if (!canGenerate()) throw new Error("Image generation is no longer available to the worker.");
          imageInputs(
            args,
            (path) => localPath(cwd, path),
            host.tools.some((item) => item.name === "read"),
          );
        }
        if (tool.name === "bash" && launchesAgent(string(args.command, "command")))
          throw new Error("Workers cannot launch external agents.");
        if (["read", "edit", "write", "ls", "grep", "find"].includes(tool.name)) {
          const target = localPath(cwd, string(args.path ?? ".", "path"));
          if (
            (tool.name === "write" || tool.name === "edit") &&
            owns &&
            (!owns(target) || lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
          )
            throw new Error("This file is outside your assignment.");
          args.path = target;
        }
        if (tool.name === "bash" && !sameCheckout) {
          const dir = `'${cwd.replaceAll("'", "'\\''")}'`;
          args.command = `cd -- ${dir} && (\n${string(args.command, "command")}\n)`;
        }
        const outcome = await workerCall(tool.name, () =>
          host.executeTool(tool.name, args, {
            signal,
            onUpdate: onOutput
              ? (partial) => {
                  const chunk = partial.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
                  if (chunk) onOutput(chunk);
                }
              : undefined,
          }),
        );
        const text = outcome.result.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
        if (outcome.isError) throw new Error(text || `${tool.name} failed.`);
        if (tool.name === "image_gen") {
          const details = outcome.result.details as { savedPath?: string } | undefined;
          if (!details?.savedPath) throw new Error("No saved image path was returned.");
          return details.savedPath;
        }
        return text;
      },
    }));
  if (tools.some((tool) => tool.name === "read") && host.isProjectTrusted?.()) {
    const present = new Set(mapped.map((tool) => tool.name));
    const missing = new Set<SearchToolName>();
    for (const name of ["grep", "find", "ls"] as const) {
      if (!present.has(name)) missing.add(name);
    }
    if (missing.size) mapped.push(...fallbackSearchTools(cwd, missing, localPath));
  }
  return mapped;
}
