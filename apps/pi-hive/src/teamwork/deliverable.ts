import { lstatSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { fileIn } from "../runtime/ownership.ts";
import { checkCommand, incomplete } from "./evidence.ts";
import type { Member } from "./team.ts";

export function completed(actor: Member) {
  return actor.state === "waiting" && !!actor.latest && !incomplete(actor.latest) && !actor.evidence.hasBlockingFailure;
}

export function deliverable(cwd: string, route: string, actors: Member[], value: unknown) {
  if (typeof value !== "string" || !value.trim() || isAbsolute(value)) return;
  const file = fileIn(cwd, value);
  const path = resolve(cwd, file);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || !info.size) return;
  if (route === "proof" && basename(file) !== "final_proof.tex") return;
  if (route === "lean" && !file.endsWith(".lean")) return;
  const producer = actors.find(
    (actor) =>
      actor.cwd === cwd &&
      actor.evidence.produced(path) &&
      (route !== "optimizer" || actor.role.alias === "teamwork_worker"),
  );
  if (!producer || producer.evidence.incompleteProofs.has(path)) return;
  if (route === "lean" && !claimed(producer, path)) return;
  return file;
}

// Match an actual successful invocation, not a mention of the filename in an
// arbitrary shell pipeline. Leave shell execution and approval to Pi.
function invocation(command: string) {
  if (!checkCommand(command) || /[;&|<>$\x60\r\n]/.test(command)) return [];
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
}

function claimed(actor: Member, path: string) {
  return actor.evidence.beforeWriting(path).some((command) => {
    const [program, ...args] = invocation(command);
    return (
      !!program &&
      basename(program) === "state_manager_bin" &&
      args[0] === "claim_next" &&
      !args.some((arg) => /^-(?:h|-help|-version)$/.test(arg))
    );
  });
}

export function checkedArtifact(reviewer: Member, artifact: string, lean: boolean) {
  return reviewer.evidence.verifiedCommands().some((command) => {
    const [program, ...args] = invocation(command);
    if (!program || !args.some((arg) => resolve(reviewer.cwd, arg) === resolve(reviewer.cwd, artifact))) return false;
    const name = basename(program);
    if (lean) {
      const direct = name === "lean" && args.length === 1;
      const lake = name === "lake" && args.length === 3 && args[0] === "env" && args[1] === "lean";
      return (direct || lake) && !args.at(-1)?.startsWith("-");
    }
    if (basename(artifact) === "final_proof.tex") {
      const checker = /^(?:verify|check|validate)(?:[-_.]|$)|^(?:pdf|lua|xe)?latex(?:mk)?$/i;
      return checker.test(name) || (/^(?:python3?|node|bash|sh)$/.test(name) && checker.test(basename(args[0])));
    }
    return !["cat", "head", "tail", "test", "ls", "stat", "touch", "wc", "sh", "bash"].includes(name);
  });
}
