import { resolve } from "node:path";
import { object, string } from "./values.ts";

// Pi's edit has one path. Multi-file replacements such as pi-multiedit
// instead carry one path per edit. Never authorize a pattern as a literal file.
function entries(name: string, input: Record<string, unknown>) {
  if (name !== "edit" || !Array.isArray(input.edits)) return [input];
  const edits = input.edits.map(object);
  if (edits.some((item) => item.glob !== undefined)) throw new Error("Use explicit paths for worker edits.");
  return input.path === undefined ? edits : [input, ...edits.filter((item) => item.path !== undefined)];
}

export function filePaths(name: string, input: Record<string, unknown>): string[] {
  return entries(name, input).map((item) => string(item.path, "path"));
}

export function writePaths(cwd: string, name: string, input: Record<string, unknown>) {
  try {
    const paths = filePaths(name, input);
    if (paths.length) return [...new Set(paths.map((path) => resolve(cwd, path)))];
  } catch {
    // A rejected call without an identifiable target still blocks a successful verdict.
  }
  return [""];
}

export function resolveFileInputs(name: string, input: Record<string, unknown>, resolve: (path: string) => string) {
  if (name === "edit" && Array.isArray(input.edits)) input.edits = input.edits.map((item) => ({ ...object(item) }));
  for (const item of entries(name, input)) {
    const path = item.path ?? (["ls", "grep", "find"].includes(name) ? "." : undefined);
    item.path = resolve(string(path, "path"));
  }
}
