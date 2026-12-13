import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { inside, toolPath } from "./tools.ts";

// Grants name individual files, not directories. Check the chain again on every mutation.
export function fileIn(cwd: string, path: string) {
  const absolute = toolPath(cwd, path);
  if (!inside(cwd, absolute) || absolute === cwd) throw new Error("A file inside the workspace is required.");
  const name = relative(cwd, absolute);
  const parts = name.split(sep);
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new Error("Repository metadata cannot be assigned.");
  let parent = cwd;
  for (const part of parts) {
    parent = join(parent, part);
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (!entry) break;
    if (parent === absolute ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory())
      throw new Error("Assigned paths must use regular files and directories without links.");
  }
  return name;
}

export function fileKey(cwd: string, file: string) {
  return resolve(realpathSync(cwd), file).normalize("NFC").toLowerCase();
}
