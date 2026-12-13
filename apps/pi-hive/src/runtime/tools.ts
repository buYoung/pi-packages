import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { hasMarker } from "./masking.ts";
import type { Action } from "./model.ts";
import { string } from "./values.ts";

export type Access = "read" | "test" | "write" | "files";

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

function localPath(cwd: string, input: string) {
  const target = toolPath(cwd, input);
  let parent = target;
  while (!lstatSync(parent, { throwIfNoEntry: false }) && parent !== dirname(parent)) parent = dirname(parent);
  if (!inside(cwd, target) || !inside(realpathSync(cwd), realpathSync(parent)))
    throw new Error("Path is outside this worker's workspace.");
  return target;
}

// Never construct an unguarded Pi file or shell tool for a child. The parent still
// validates each call, emits tool events and applies its approval and result hooks.
export function hostTools(
  host: ExtensionToolContext,
  access: Access,
  cwd = host.cwd,
  owns?: (path: string) => boolean,
): Action[] {
  const allowed = new Set(["read", "grep", "find", "ls", "web_search", "fetch_content"]);
  if (access === "test" || access === "write") allowed.add("bash");
  if (access === "write" || (access === "files" && owns)) {
    allowed.add("edit");
    allowed.add("write");
  }
  return host.tools
    .filter((tool) => allowed.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async run(raw, signal, masked) {
        signal.throwIfAborted();
        const args = { ...raw };
        if (["edit", "write", "bash"].includes(tool.name) && (masked || hasMarker(JSON.stringify(args))))
          throw new Error("Cannot use a masked value in a mutation.");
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
        if (tool.name === "bash" && cwd !== host.cwd) {
          const dir = `'${cwd.replaceAll("'", "'\\''")}'`;
          args.command = `cd -- ${dir} && (\n${string(args.command, "command")}\n)`;
        }
        const outcome = await host.executeTool(tool.name, args, { signal });
        const text = outcome.result.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
        if (outcome.isError) throw new Error(text || `${tool.name} failed.`);
        return text;
      },
    }));
}
