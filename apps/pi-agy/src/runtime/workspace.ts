import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
export const workspaceModes = ["inherit", "share", "branch"] as const;
export type Workspace = (typeof workspaceModes)[number];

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
  return path;
}
