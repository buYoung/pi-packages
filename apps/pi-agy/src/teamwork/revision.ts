import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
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

export async function revision(cwd: string, signal: AbortSignal) {
  const paths = (await inputs(cwd, signal)).sort();
  const hash = createHash("sha256");
  for (const name of paths) {
    signal.throwIfAborted();
    const path = join(cwd, name);
    if (!inside(cwd, path)) throw new Error("Invalid project path.");
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    hash.update(JSON.stringify([name, info.mode, info.size]));
    if (info.isSymbolicLink()) hash.update(await readlink(path));
    else if (info.isFile()) {
      for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    }
  }
  return hash.digest("hex");
}
