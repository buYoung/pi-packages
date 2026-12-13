import { isAbsolute, sep } from "node:path";
import { fileIn, fileKey } from "../runtime/ownership.ts";
import { string } from "../runtime/values.ts";
import type { Member, State } from "./board.ts";

export function assignFiles(state: State, worker: Member, files: unknown) {
  if (files === undefined) return;
  if (worker.owner !== "coordinator") throw new Error("Only the coordinator may grant file access.");
  if (!Array.isArray(files) || !files.length) throw new Error("Assign specific relative files.");
  const assigned = new Set(
    state.members.flatMap((m) => (m.status === "killed" ? [] : (m.files ?? []).map((file) => fileKey(m.cwd, file)))),
  );
  worker.files = files.map((value) => {
    const file = string(value, "file");
    if (isAbsolute(file) || file.includes("\0")) throw new Error("Use a project-relative file name.");
    const name = fileIn(worker.cwd, file);
    const id = fileKey(worker.cwd, name);
    if ([...assigned].some((other) => other === id || other.startsWith(id + sep) || id.startsWith(other + sep)))
      throw new Error(`File already assigned: ${name}`);
    assigned.add(id);
    return name;
  });
}

export function ownsFile(worker: Member, path: string) {
  return worker.status === "working" && !!worker.files?.includes(fileIn(worker.cwd, path));
}
