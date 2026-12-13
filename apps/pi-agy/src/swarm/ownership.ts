import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { inside, toolPath } from "../runtime/tools.ts";
import { string } from "../runtime/values.ts";
import type { Member, State } from "./board.ts";

// Grants name individual files, not directories. Check the chain again on every mutation.
function fileIn(cwd: string, path: string) {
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

function key(cwd: string, file: string) {
  return resolve(realpathSync(cwd), file).normalize("NFC").toLowerCase();
}

export function assignFiles(state: State, worker: Member, files: unknown) {
  if (files === undefined) return;
  if (worker.owner !== "coordinator") throw new Error("Only the coordinator may grant file access.");
  if (!Array.isArray(files) || !files.length) throw new Error("Assign specific relative files.");
  const assigned = new Set(
    state.members.flatMap((m) => (m.status === "killed" ? [] : (m.files ?? []).map((file) => key(m.cwd, file)))),
  );
  worker.files = files.map((value) => {
    const file = string(value, "file");
    if (isAbsolute(file) || file.includes("\0")) throw new Error("Use a project-relative file name.");
    const name = fileIn(worker.cwd, file);
    const id = key(worker.cwd, name);
    if ([...assigned].some((other) => other === id || other.startsWith(id + sep) || id.startsWith(other + sep)))
      throw new Error(`File already assigned: ${name}`);
    assigned.add(id);
    return name;
  });
}

export function ownsFile(worker: Member, path: string) {
  return worker.status === "working" && !!worker.files?.includes(fileIn(worker.cwd, path));
}
