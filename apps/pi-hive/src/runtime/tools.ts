import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { launchesAgent, queryOperations, workerCall } from "./delegation.ts";
import { resolveFileInputs } from "./file-input.ts";
import { imageDeclaration, imageInputs } from "./images.ts";
import { diagnoseMaskedMutation, hasMarker } from "./masking.ts";
import type { Action } from "./model.ts";
import { deferred, fileTools, packageAllowed, readOnly, sameRegistration, unavailable } from "./policy.ts";
import { fallbackSearchTools, type SearchToolName } from "./search-tools.ts";
import { localTodo, runTodo } from "./todo.ts";
import { string } from "./values.ts";

export type Access = "read" | "test" | "write" | "files";
export type ToolRegistry = Pick<ExtensionAPI, "getAllTools"> & Partial<Pick<ExtensionAPI, "getActiveTools">>;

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

function declaration(tool: ExtensionToolContext["tools"][number]) {
  if (tool.name === "image_gen") return imageDeclaration(tool.parameters);
  const ops = queryOperations(tool.name);
  if (!ops) return { description: tool.description, parameters: tool.parameters };
  const parameters = tool.parameters as { properties?: Record<string, unknown> };
  return {
    description: "Query existing records without changing or launching agents.",
    parameters: { ...parameters, properties: { ...parameters.properties, op: { type: "string", enum: ops } } },
  };
}

// Never instantiate Pi's file or shell tools for a child. The parent runs
// validation, approval and result hooks, including those of replacement tools.
export function hostTools(
  host: ExtensionToolContext,
  access: Access,
  cwd = host.cwd,
  owns?: (path: string) => boolean,
  registry?: ToolRegistry,
): Action[] {
  const tools = host.tools;
  const sameCheckout = sameDir(cwd, host.cwd);
  const write = access === "write" || (access === "files" && !!owns);
  const trusted = () => !!host.isProjectTrusted?.();
  const all = trusted() ? (registry?.getAllTools?.() ?? []) : [];
  const metadata = new Map(all.map((tool) => [tool.name, tool]));
  const active = registry?.getActiveTools?.();
  const packages = (info: ToolInfo) =>
    sameCheckout &&
    packageAllowed(info, access, !!owns) &&
    (info.name !== "image_gen" || registry?.getActiveTools?.().includes(info.name));
  const current = (name: string) => {
    const original = metadata.get(name);
    if (!original || !trusted() || !host.tools.some((tool) => tool.name === name)) return;
    const latest = registry?.getAllTools().find((tool) => tool.name === name);
    return latest && sameRegistration(original, latest) ? latest : undefined;
  };
  // A nested call must not skip Hive's path rewriting, check limits, or evidence collection.
  const nested = (name: string, args: Record<string, unknown>) => {
    const info = current(name);
    if (!info || !sameCheckout || unavailable(info, args) || hasMarker(JSON.stringify(args))) return false;
    if (["read", "grep", "find", "ls"].includes(name)) {
      const path = string(args.path ?? ".", "path");
      if (/^[@~]/.test(path)) return false;
      localPath(cwd, path);
      return true;
    }
    return !fileTools.has(name) && !["bash", "image_gen", "todo"].includes(name) && !!packages(info);
  };

  const mapped: Action[] = [];
  for (const tool of tools) {
    const { name } = tool;
    const info = metadata.get(name);
    const file = fileTools.has(name);
    const changing = name === "write" || name === "edit";
    const shell = name === "bash";
    const external = !file && !shell;
    if (info && unavailable(info)) continue;
    if (changing && !write) continue;
    if (shell && access !== "test" && access !== "write") continue;
    if (external && !(info ? packages(info) : name === "web_search" || name === "fetch_content")) continue;
    const probe = external && !!info && readOnly(info);
    mapped.push({
      name,
      ...declaration(tool),
      hostValidated: true,
      probe,
      deferred: !!info && deferred(info, active),
      async run(raw, signal, masked, maskedReason, onOutput, owner) {
        signal.throwIfAborted();
        if (info) {
          const latest = current(name);
          if (!latest || unavailable(latest, raw) || (external && !packages(latest)))
            throw new Error("This tool is no longer available to the worker.");
        }
        const args = { ...raw };
        if ((changing || shell || (external && !probe)) && (masked || hasMarker(JSON.stringify(args))))
          throw new Error(maskedReason || diagnoseMaskedMutation(raw, args));
        if (info && localTodo(info)) {
          if (!owner) throw new Error("Task lists require a worker session.");
          return runTodo(host, info.sourceInfo.path, owner, args, signal);
        }
        if (name === "image_gen") {
          imageInputs(
            args,
            (path) => localPath(cwd, path),
            host.tools.some((item) => item.name === "read"),
          );
        }
        if (file)
          resolveFileInputs(name, args, (path) => {
            const target = localPath(cwd, path);
            if (changing && owns && (!owns(target) || lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()))
              throw new Error("This file is outside your assignment.");
            return target;
          });
        if (shell) {
          const command = string(args.command, "command");
          if (launchesAgent(command)) throw new Error("Workers cannot launch external agents.");
          if (!sameCheckout) {
            const dir = `'${cwd.replaceAll("'", "'\\''")}'`;
            args.command = `cd -- ${dir} && (\n${command}\n)`;
          }
        }
        const outcome = await workerCall(
          name,
          () =>
            host.executeTool(name, args, {
              signal,
              onUpdate: onOutput
                ? (partial) => {
                    const chunk = partial.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
                    if (chunk) onOutput(chunk);
                  }
                : undefined,
            }),
          nested,
        );
        const text = outcome.result.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
        if (outcome.isError) throw new Error(text || `${name} failed.`);
        if (name === "image_gen") {
          const details = outcome.result.details as { savedPath?: string } | undefined;
          if (!details?.savedPath) throw new Error("No saved image path was returned.");
          return details.savedPath;
        }
        return text || (outcome.result.structuredContent ?? "");
      },
    });
  }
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
