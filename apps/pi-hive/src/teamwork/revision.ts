import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { fileIn } from "../runtime/ownership.ts";
import { inside } from "../runtime/tools.ts";

// Check content, not mtimes: a build can rewrite a generated file without changing the inputs.
async function inputs(cwd: string, signal: AbortSignal) {
  if (existsSync(join(cwd, ".git"))) {
    const { stdout } = await promisify(execFile)(
      "git",
      ["-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd, signal, maxBuffer: 32 * 1024 * 1024 },
    );
    return stdout.split("\0").filter(Boolean);
  }
  const files: string[] = [];
  async function walk(dir: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(join(cwd, dir), { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  }
  await walk(".");
  return files;
}

// Explicit assignments stay in the snapshot even if ignored by Git.
export async function snapshot(cwd: string, signal: AbortSignal, assigned: string[] = []) {
  const paths = new Set(await inputs(cwd, signal));
  for (const file of assigned) paths.add(fileIn(cwd, file));
  const files = new Map<string, string>();
  for (const name of [...paths].sort()) {
    const hash = createHash("sha256");
    signal.throwIfAborted();
    const path = join(cwd, name);
    if (!inside(cwd, path)) throw new Error("Invalid project path.");
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    hash.update(JSON.stringify([info.mode, info.size]));
    if (info.isSymbolicLink()) hash.update(await readlink(path));
    else if (info.isFile()) {
      for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    }
    files.set(relative(cwd, path), hash.digest("hex"));
  }
  return files;
}

export function fingerprint(files: Map<string, string>) {
  const hash = createHash("sha256");
  for (const entry of files) hash.update(JSON.stringify(entry));
  return hash.digest("hex");
}

export async function revision(cwd: string, signal: AbortSignal, assigned: string[] = []) {
  return fingerprint(await snapshot(cwd, signal, assigned));
}
