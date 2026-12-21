import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { text } from "./values.ts";

const run = promisify(execFile);
export const workspaceModes = ["inherit", "share", "branch"] as const;
export type Workspace = (typeof workspaceModes)[number];
export const worktreeParameter = {
  ...text,
  description: "Path of an existing Git worktree of this repository to work in.",
};

// Use a local clone for each private working copy. Never remove the user's checkout or unpublished changes.
export async function workspace(ctx: ExtensionContext, base: string, dir: string, mode: unknown, signal: AbortSignal) {
  if (mode === undefined || mode === "inherit") return base;
  if (mode !== "share" && mode !== "branch") throw new Error("Unknown workspace mode.");
  if (!ctx.isProjectTrusted()) throw new Error("Isolated workspaces require a trusted project.");
  const git = async (args: string[]) =>
    run("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: base,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  const top = (await git(["rev-parse", "--show-toplevel"])).stdout.trim();
  if (realpathSync(top) !== realpathSync(base))
    throw new Error("Start from the Git repository root for isolated workers.");
  const path = join(dir, "checkout");
  await git(["clone", "--quiet", mode === "share" ? "--shared" : "--no-hardlinks", "--", top, path]);
  await git(["-C", path, "remote", "remove", "origin"]);
  return path;
}

// Only a checked-out worktree that Git lists for the session's repository. Never any other directory.
export async function linkedWorktree(ctx: ExtensionContext, path: unknown, signal: AbortSignal) {
  if (typeof path !== "string" || !path.trim()) throw new Error("Expected a worktree path.");
  if (!ctx.isProjectTrusted()) throw new Error("Worktrees require a trusted project.");
  const real = (target: string) => {
    try {
      return realpathSync(target);
    } catch {
      return undefined;
    }
  };
  const requested = real(resolve(ctx.cwd, path.trim()));
  let stdout = "";
  try {
    ({ stdout } = await run("git", ["-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain", "-z"], {
      cwd: ctx.cwd,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }));
  } catch {
    // Outside a Git repository nothing qualifies.
    signal.throwIfAborted();
  }
  for (const record of stdout.split("\0\0")) {
    const fields = record.split("\0");
    const listed = fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
    if (listed && !fields.includes("bare") && requested && real(listed) === requested) return requested;
  }
  throw new Error("Expected an existing Git worktree of this repository. Create it with git worktree add first.");
}
