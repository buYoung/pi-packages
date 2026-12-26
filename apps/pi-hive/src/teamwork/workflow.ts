import { join, relative, resolve } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Mask } from "../runtime/masking.ts";
import type { ModelLevels, RecordUsage, WorkerEvents } from "../runtime/model.ts";
import type { RunObserver } from "../runtime/run-observer.ts";
import type { ToolRegistry } from "../runtime/tools.ts";
import { atomicWrite, bounded, parse, string } from "../runtime/values.ts";
import { checkedArtifact, completed, deliverable } from "./deliverable.ts";
import { documentReview } from "./document.ts";
import { engineering } from "./engineering.ts";
import { checkCommand, incomplete } from "./evidence.ts";
import { campaign } from "./measurements.ts";
import { revision } from "./revision.ts";
import { light, mathematics } from "./stages.ts";
import { type Member, Team } from "./team.ts";

const routes = {
  general: "teamwork_orchestrator",
  document: "teamwork_document",
  lean: "teamwork_lean",
  proof: "teamwork_proof",
  mathematics: "teamwork_pipeline",
  optimizer: "teamwork_optimizer",
  light: "teamwork_swe",
  legacy: "teamwork_legacy_orchestrator",
};
type Route = keyof typeof routes;

export function parameters(input: string) {
  const match = /^\[([^\]\n]+)\]\s*/.exec(input);
  const names = match?.[1].split(/[,\s]+/).filter(Boolean) ?? [];
  const skip = names.includes("skip-interview");
  return {
    skip,
    task: skip ? input.slice(match![0].length) : input,
    unknown: skip ? names.filter((n) => n !== "skip-interview") : [],
  };
}

async function interview(team: Team, host: ExtensionToolContext, task: string, dir: string, signal: AbortSignal) {
  if (!host.hasUI) throw new Error("Teamwork needs an interview or an explicit [skip-interview] request.");
  let interviewer = team.child(undefined, "teamwork_interviewer");
  let retried = false;
  let input = `Request:\n${task}\nDraft a precise task in the user's language. Include acceptance criteria and constraints. Return JSON only: {"draft":"...","questions":"..."} with all remaining questions together, including prohibited shortcuts where relevant. Do not assume permission for external actions.`;
  for (;;) {
    let result: Record<string, unknown>;
    let draft: string;
    try {
      result = parse(await team.run(interviewer, input, { direct: true, readOnly: true }));
      draft = string(result.draft, "draft");
    } catch (error) {
      if (retried || signal.aborted) throw error;
      retried = true;
      interviewer = team.child(undefined, "teamwork_interviewer");
      input = `Original request: ${task}\n${input}`;
      continue;
    }
    atomicWrite(join(dir, "prompt_draft.md"), draft);
    const choice = await host.ui.select(
      [draft, result.questions].filter(Boolean).join("\n\n"),
      ["Revise", "Approve", "Use original request", "Cancel"],
      { signal },
    );
    team.ensureTrusted();
    if (choice === "Approve") {
      team.finish(interviewer);
      return draft;
    }
    if (choice === "Use original request") {
      team.finish(interviewer);
      return task;
    }
    if (choice !== "Revise") return;
    const reply = await host.ui.editor("Answers or changes");
    team.ensureTrusted();
    if (!reply) return;
    input = `Revise the draft using this user feedback. Same JSON format.\n${team.protect(reply)}`;
  }
}

async function selectRoute(team: Team, task: string): Promise<Route> {
  // Only an explicit leading selector opts into a legacy workflow.
  if (/^(?:teamwork_swe|SWE Light)(?=[:\s]|$)/i.test(task)) return "light";
  if (/^(?:teamwork_legacy_orchestrator|SWE Project)(?=[:\s]|$)/i.test(task)) return "legacy";
  const response = parse(
    await team.route(
      `Classify this request. Return only JSON {"route":"general","reason":"..."}. In priority order: document for assessing a supplied document; lean for explicitly machine-checked Lean 4 proofs; general for other Lean questions; proof for mathematical proofs explicitly requesting a very large team; mathematics for other mathematical proofs; optimizer for optimizing a quantitative metric on an existing runnable benchmark; general for other work including code, research and operations.\n${task}`,
    ),
  );
  const key = string(response.route, "route");
  if (!Object.hasOwn(routes, key) || key === "light" || key === "legacy") throw new Error("Unknown Teamwork route.");
  return key as Route;
}

function roundLimit(route: Route, task: string) {
  if (route === "light") return 2;
  if (route !== "mathematics") return 5;
  const profile = /\b(?:use (?:the )?)?(small|medium|large) profile\b/i.exec(task)?.[1].toLowerCase();
  return profile === "small" ? 2 : profile === "large" ? 5 : 3;
}

async function specialist(
  team: Team,
  route: Route,
  task: string,
  dir: string,
  host: ExtensionToolContext,
  signal: AbortSignal,
) {
  const cwd = team.cwd;
  const lead = team.child(undefined, routes[route]);
  let brief = task;
  let check: Member | undefined;
  if (["document", "lean", "optimizer"].includes(route)) {
    check = team.child(undefined, "teamwork_dependency");
    const preflight = parse(
      await team.run(
        check,
        `Inspect prerequisites for ${route}: ${task}. Use tools (find, grep, ls, read, or bash where permitted) for evidence. For documents use read on each source. For Lean check state_manager_bin and Lean. For optimization require a runnable benchmark and an independent evaluator. Return only JSON {"status":"READY"|"MISSING"|"OUTAGE","evidence":"..."}. Never install anything.`,
        { direct: true, readOnly: route === "document" },
      ),
    );
    if (preflight.status !== "READY") return `BLOCKED: ${JSON.stringify(preflight)}`;
    if (
      check.evidence.hasBlockingFailure ||
      !(route === "document" ? check.evidence.reads.size : check.evidence.commands.some(checkCommand))
    )
      return "BLOCKED: no verified preflight evidence.";
    team.finish(check);
    brief += `\nPreflight: ${string(preflight.evidence, "evidence")}`;
  }
  const benchmark = route === "optimizer" ? await campaign(team, lead, brief, cwd, dir, signal) : undefined;
  if (benchmark)
    brief += `\nLocked baseline: ${JSON.stringify(benchmark.baseline)}. Change only the candidate file. Keep benchmark inputs, evaluator and commands unchanged.`;
  if (route === "lean")
    brief +=
      "\nHave the proof worker run state_manager_bin claim_next before writing the assembled proof. Produce a checked .lean file. If the manager or kernel is unavailable, report blocked.";
  const auditor =
    route === "document"
      ? "teamwork_document_victory_auditor"
      : route === "optimizer"
        ? "teamwork_optimizer_victory_auditor"
        : "teamwork_victory_auditor";
  let request = brief;
  const questions = new Set<string>();
  const limit = roundLimit(route, task);
  let round = 0;
  while (round < limit) {
    team.ensureTrusted();
    const document = route === "document" && check ? await documentReview(team, lead, request, dir, check) : undefined;
    const output: Record<string, unknown> =
      document ??
      (route === "mathematics"
        ? await mathematics(team, lead, request, dir, round)
        : route === "light"
          ? await light(team, lead, request)
          : parse(
              await team.run(
                lead,
                `${request}\nDispatch specialists for this attempt. Have a worker use edit/write on the deliverable in this checkout. Return only JSON {"status":"complete"|"blocked"|"paused","report":"substantive result with evidence","artifact":"relative deliverable path"}. A pristine optimization baseline, missing artifacts, unverified proofs or failed checks are blocked, not complete.`,
              ),
            ));
    const report = string(output.report, "report");
    if (output.status === "paused") {
      if (host.hasUI && !questions.has(report)) {
        questions.add(report);
        const answer = await host.ui.input(report, undefined, { signal });
        team.ensureTrusted();
        if (answer?.trim()) {
          team.restrictShell(answer);
          brief += `\nUser clarification: ${team.protect(answer)}`;
          request = brief;
          continue;
        }
      }
      return `PAUSED: ${report}`;
    }
    round++;
    if (output.status === "retry") {
      request = `${brief}\nRepair the previous attempt:\n${report}`;
      continue;
    }
    if (output.status !== "complete" || incomplete(report)) return `BLOCKED: ${report}`;
    const actors = team.contributions(lead);
    let artifact: string | undefined;
    if (route !== "mathematics" && route !== "document" && route !== "light") {
      if (lead.evidence.hasBlockingFailure || !actors.length || actors.some((member) => !completed(member)))
        return "BLOCKED: no complete specialist evidence for this attempt.";
      if (route === "legacy") {
        if (
          !actors.some(
            (member) =>
              member.role.alias === "teamwork_worker" && member.evidence.writes.size && member.evidence.current(),
          )
        )
          return "BLOCKED: no verified implementation.";
      } else {
        artifact = deliverable(cwd, route, actors, output.artifact);
        if (!artifact)
          return route === "lean"
            ? "BLOCKED: missing Lean deliverable or state-manager claim."
            : "BLOCKED: missing or invalid deliverable.";
      }
    }
    let measuredRevision: string | undefined;
    if (benchmark && artifact) {
      const measurements = await benchmark.evaluate(artifact);
      if (!measurements.pass || artifact === "pristine") {
        request = `${brief}\nNo verified improvement yet. Retain the workload and correct the candidate.\n${JSON.stringify(measurements)}`;
        continue;
      }
      measuredRevision = measurements.candidate.revision;
      output.measurements = measurements;
    }
    const reviewer =
      route === "lean"
        ? team.child(lead, "teamwork_verifier")
        : team.child(route === "light" ? lead : undefined, auditor);
    const outputs = artifact
      ? [resolve(cwd, artifact)]
      : actors.flatMap((member) => (member.cwd === cwd ? [...member.evidence.writes.keys()] : []));
    const candidate = await revision(cwd, signal, outputs);
    const verification =
      route === "document"
        ? "Use read to verify every source range independently. Hive recorded completed stages and successful reads in stages. Reject process claims that contradict those records. Report evidence about the source, not worker IDs."
        : route === "lean"
          ? "Run lean or lake env lean on the exact assembled file."
          : artifact
            ? "Run a substantive check with the deliverable path as an argument."
            : route === "mathematics"
              ? "Check the derivation."
              : "Inspect the result independently using find, grep, ls, and read (or check commands where applicable).";
    const activity = actors.map(({ role, worker, evidence, cwd }) => ({
      role: role.key,
      calls: [...worker.calls],
      writes: [...evidence.writes.keys()].map((path) => relative(cwd, path)),
    }));
    const record = activity.length ? `Hive recorded these specialist actions: ${JSON.stringify(activity)}.\n` : "";
    const audit = parse(
      await team.run(
        reviewer,
        `Verify independently against the original task:\n${brief}\nCandidate:\n${JSON.stringify(output)}\n${record}${verification} Return JSON only {"pass":boolean,"evidence":"specific checks or objections"}.`,
        { direct: true, readOnly: route === "document" },
      ),
    );
    team.finish(reviewer);
    const evidence = string(audit.evidence, "evidence");
    const unchanged = candidate === (await revision(cwd, signal, outputs));
    team.ensureTrusted();
    const verified =
      route === "mathematics" ||
      (document
        ? document.confirmedBy?.(reviewer)
        : artifact
          ? checkedArtifact(reviewer, artifact, route === "lean")
          : reviewer.evidence.examined(outputs));
    if (
      audit.pass === true &&
      !incomplete(evidence) &&
      !reviewer.evidence.hasBlockingFailure &&
      verified &&
      unchanged &&
      (!benchmark || candidate === measuredRevision)
    ) {
      team.finishAll([lead, ...actors]);
      return `${report}\n\nVerified: ${evidence}`;
    }
    request = `${brief}\nRevisit the candidate. Verification did not pass. Recheck the artifact with fresh specialists.\n${report}\n${evidence}`;
  }
  return "BLOCKED: the final audit did not pass.";
}

export async function teamwork(
  host: ExtensionToolContext,
  input: string,
  dir: string,
  signal: AbortSignal,
  progress: (text: string) => void,
  record?: RecordUsage,
  mask?: Mask,
  modelLevels?: ModelLevels,
  registry?: ToolRegistry,
  cwd?: string,
  events?: WorkerEvents,
  observer?: RunObserver,
) {
  const { skip, task: original, unknown } = parameters(input);
  if (!original.trim()) throw new Error("A task is required.");
  if (unknown.length) progress(`Ignored parameters: ${unknown.join(", ")}`);
  const team = new Team(host, dir, signal, progress, record, mask, modelLevels, registry, cwd, events, observer);
  const request = team.protect(original);
  const task = skip ? request : await interview(team, host, request, dir, signal);
  if (!task) return "Interview cancelled; no work dispatched.";
  team.restrictShell(original);
  team.restrictShell(task);
  team.ensureTrusted();
  atomicWrite(join(dir, "ORIGINAL_REQUEST.md"), task);
  const route = await selectRoute(team, task);
  observer?.onRoute?.(route);
  atomicWrite(join(dir, "BRIEFING.md"), `Route: ${route}\n\n${task}`);
  const report = () => JSON.stringify(team.roster());
  let last = "";
  const monitor = setInterval(() => {
    if (signal.aborted) return;
    const snapshot = report();
    if (last !== snapshot) progress(`${route} · ${team.roster().filter((x) => x.state === "working").length} active`);
    last = snapshot;
  }, 480000);
  monitor.unref();
  try {
    const result =
      route === "general"
        ? await engineering(team, team.child(undefined, routes.general), task, dir, team.cwd, signal)
        : await specialist(team, route, task, dir, host, signal);
    team.ensureTrusted();
    atomicWrite(join(dir, "handoff.md"), result);
    return `${bounded(result)}\nRun: ${dir}`;
  } finally {
    clearInterval(monitor);
    atomicWrite(join(dir, "roster.json"), report());
  }
}
