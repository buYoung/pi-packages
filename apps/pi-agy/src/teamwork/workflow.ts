import { lstatSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Mask } from "../runtime/masking.ts";
import type { RecordUsage } from "../runtime/model.ts";
import { inside } from "../runtime/tools.ts";
import { atomicWrite, bounded, object, parse, string } from "../runtime/values.ts";
import { campaign } from "./measurements.ts";
import { revision } from "./revision.ts";
import { documentReview, light, mathematics, settle } from "./stages.ts";
import { Team } from "./team.ts";

type Actor = ReturnType<Team["child"]>;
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
    try {
      result = parse(await team.run(interviewer, input, { direct: true, readOnly: true }));
    } catch (error) {
      if (retried || signal.aborted) throw error;
      retried = true;
      interviewer = team.child(undefined, "teamwork_interviewer");
      input = `Original request: ${task}\n${input}`;
      continue;
    }
    const draft = string(result.draft, "draft");
    atomicWrite(join(dir, "prompt_draft.md"), draft);
    const choice = await host.ui.select(
      [draft, result.questions].filter(Boolean).join("\n\n"),
      ["Revise", "Approve", "Use original request", "Cancel"],
      { signal },
    );
    signal.throwIfAborted();
    if (choice === "Approve") return draft;
    if (choice === "Use original request") return task;
    if (choice !== "Revise") return;
    const reply = await host.ui.editor("Answers or changes");
    if (!reply) return;
    input = `Revise the draft using this user feedback. Same JSON format.\n${reply}`;
  }
}

async function selectRoute(team: Team, task: string): Promise<Route> {
  if (/\b(?:teamwork_swe|SWE Light)\b/i.test(task)) return "light";
  if (/\b(?:teamwork_legacy_orchestrator|SWE Project)\b/i.test(task)) return "legacy";
  const response = parse(
    await team.route(
      `Classify this request. Return only JSON {"route":"general","reason":"..."}. In priority order: document for assessing a supplied document; lean for explicitly machine-checked Lean 4 proofs; general for other Lean questions; proof for mathematical proofs explicitly requesting a very large team; mathematics for other mathematical proofs; optimizer for optimizing a quantitative metric on an existing runnable benchmark; general for other work including code, research and operations.\n${task}`,
    ),
  );
  const key = string(response.route, "route");
  if (!Object.hasOwn(routes, key) || key === "light" || key === "legacy") throw new Error("Unknown Teamwork route.");
  return key as Route;
}

interface Slice {
  task: string;
  files: string[];
  owner: Actor;
}

async function engineering(team: Team, lead: Actor, task: string, dir: string, cwd: string, signal: AbortSignal) {
  const child = (name: string) => team.child(lead, `teamwork_${name}`);
  const miner = child("spec_miner");
  const tester = child("test_writer");
  let spec = await team.run(
    miner,
    `Original request:\n${task}\nDraft a focused implementation and acceptance specification. Separate file ownership. Do not edit.`,
    { direct: true },
  );
  for (let round = 0; ; round++) {
    const audit = await team.run(
      child("spec_reviewer"),
      `Original request:\n${task}\nSpecification:\n${spec}\nReturn JSON only {"pass":true,"findings":"..."}.`,
      { direct: true },
    );
    if (parse(audit).pass === true) break;
    if (round >= 3) return `BLOCKED: specification rejected. ${audit}`;
    spec = await team.run(miner, `Revise the specification only. Address these findings:\n${audit}`, { direct: true });
  }
  atomicWrite(join(dir, "SPEC.md"), spec);
  const plan = parse(
    await team.run(
      lead,
      `Original request:\n${task}\nSpecification:\n${spec}\nPlan disjoint milestones. Return JSON only {"slices":[{"task":"...","files":["relative/path"]}]}. Use one slice with files:[] if ownership is unclear. Do not implement.`,
      { direct: true },
    ),
  );
  if (!Array.isArray(plan.slices) || !plan.slices.length || plan.slices.length > 16)
    throw new Error("Expected 1–16 milestones.");
  const slices: Slice[] = plan.slices.map((raw) => {
    const item = object(raw);
    if (!Array.isArray(item.files)) throw new Error("Missing milestone files.");
    return {
      task: string(item.task, "task"),
      files: item.files.map((p) => resolve(cwd, string(p, "file"))),
      owner: child("implementer"),
    };
  });
  const paths = slices.flatMap((s) => s.files);
  const parallel = slices.every((s) => s.files.length > 0) && new Set(paths).size === paths.length;
  const peers = JSON.stringify(
    slices.map((s) => ({ id: s.owner.worker.id, files: s.files, task: s.task })),
    null,
    2,
  );
  atomicWrite(join(dir, "PEERS.md"), peers);
  const context = `Request:\n${task}\nSpec:\n${spec}\nOwners:\n${peers}`;
  let repairs = "";
  for (let iteration = 0; iteration <= 32; iteration++) {
    signal.throwIfAborted();
    const runSlice = (s: Slice) =>
      team.run(
        s.owner,
        `${context}\nYour milestone: ${s.task}. Only change your files, never modify independent tests. Use edit/write for changes. If already satisfied report evidence.\n${repairs}`,
        { direct: true, owns: (p) => !s.files.length || s.files.includes(p) },
      );
    const reports: string[] = [];
    if (parallel) reports.push(...(await settle(slices.map(runSlice))));
    else for (const s of slices) reports.push(await runSlice(s));
    const tests = await team.run(
      tester,
      `${context}\nPrepare independent acceptance and regression checks. Do not modify product files. Reuse existing checks where sufficient. Run a smoke check.\n${repairs}`,
      { direct: true, owns: (p) => !paths.includes(p) },
    );
    const gate =
      'Return JSON only: {"pass":boolean,"evidence":"specific commands/results or reproducible issues"}. Do not modify files. Fail if evidence is insufficient.';
    const start = await revision(cwd, signal);
    const testResult = parse(
      await team.run(tester, `Gate 1: Run canonical build and checks on the integrated tree using bash. ${gate}`, {
        direct: true,
        testOnly: true,
      }),
    );
    const verified = (v: Record<string, unknown>) =>
      v.pass === true && typeof v.evidence === "string" && !!v.evidence.trim();
    const executed = tester.worker.calls.has("bash") && !tester.worker.failures.has("bash");
    const verdicts = [testResult];
    if (verified(testResult) && executed) {
      const reviewers = [child("reviewer"), child("challenger")];
      const reviews = await settle(
        reviewers.map((actor) => team.run(actor, `${context}\nGate 2: ${gate}`, { direct: true, testOnly: true })),
      );
      verdicts.push(...reviews.map(parse));
    }
    const unchanged = start === (await revision(cwd, signal));
    const passed = executed && unchanged && verdicts.length === 3 && verdicts.every(verified);
    const result = { iteration, revision: start, unchanged, executed, passed, verdicts };
    const gateFile = join(dir, "GATE_RESULT.md");
    atomicWrite(gateFile, JSON.stringify(result, null, 2));
    if (passed) {
      const summary = await team.run(
        lead,
        `Checks passed. Summarize delivery, limitations, and evidence, not the process:\n${JSON.stringify({ reports, tests, verdicts })}`,
        { direct: true, readOnly: true },
      );
      if (start === (await revision(cwd, signal))) return summary;
      atomicWrite(gateFile, JSON.stringify({ ...result, passed: false, unchanged: false }, null, 2));
    }
    if (!unchanged || passed) {
      repairs = "Inputs changed after integration. Recheck the current files; do not repeat completed edits.";
      continue;
    }
    if (!tester.worker.calls.has("bash") && !tester.worker.failures.has("bash"))
      return "BLOCKED: no Gate 1 execution evidence.";
    repairs = `Repair only outstanding findings on the current tree before rechecking. Gate 1 requires actual commands.\n${JSON.stringify(verdicts)}`;
  }
  return `BLOCKED: repair limit reached.\n${repairs}`;
}

async function specialist(
  team: Team,
  route: Route,
  task: string,
  dir: string,
  host: ExtensionToolContext,
  signal: AbortSignal,
) {
  const cwd = host.cwd;
  const lead = team.child(undefined, routes[route]);
  let request = task;
  if (["document", "lean", "optimizer"].includes(route)) {
    const check = team.child(undefined, "teamwork_dependency");
    const preflight = parse(
      await team.run(
        check,
        `Inspect prerequisites for ${route}: ${task}. Use tools for evidence. Only for Lean check state_manager_bin and Lean. Only for optimization require a runnable benchmark and an independent evaluator. Return JSON {"status":"READY"|"MISSING"|"OUTAGE","evidence":"..."}. Never install anything.`,
        { direct: true },
      ),
    );
    if (
      preflight.status === "READY" &&
      route !== "document" &&
      (!check.worker.calls.has("bash") || check.worker.failures.has("bash"))
    )
      return "BLOCKED: no verified execution environment.";
    if (preflight.status === "READY" && !check.worker.calls.size) return "BLOCKED: no preflight evidence.";
    if (preflight.status !== "READY") return `BLOCKED: ${JSON.stringify(preflight)}`;
    request += `\nPreflight: ${string(preflight.evidence, "evidence")}`;
  }
  const benchmark = route === "optimizer" ? await campaign(team, lead, request, cwd, dir, signal) : undefined;
  if (benchmark) request += `\nLocked baseline: ${JSON.stringify(benchmark.baseline)}`;
  const auditor =
    route === "document"
      ? "teamwork_document_victory_auditor"
      : route === "optimizer"
        ? "teamwork_optimizer_victory_auditor"
        : "teamwork_victory_auditor";
  for (let round = 0; round < (route === "light" ? 2 : route === "mathematics" ? 3 : 5); round++) {
    signal.throwIfAborted();
    const output: Record<string, unknown> =
      route === "document"
        ? await documentReview(team, lead, request, dir)
        : route === "mathematics"
          ? await mathematics(team, lead, request, dir, round)
          : route === "light"
            ? await light(team, lead, request)
            : parse(
                await team.run(
                  lead,
                  `${request}\nDispatch the specialists for this route. Return only JSON {"status":"complete"|"blocked"|"paused","report":"substantive result with evidence","artifact":"relative deliverable path"}. A pristine optimization baseline, missing artifacts, unverified proofs or failed checks are blocked, not complete.`,
                ),
              );
    const report = string(output.report, "report");
    if (output.status === "retry") {
      request = `${task}\nRepair the previous attempt:\n${report}`;
      continue;
    }
    if (output.status === "paused" && host.hasUI) {
      const answer = await host.ui.input(report, undefined, { signal });
      signal.throwIfAborted();
      if (answer) {
        request = `${task}\nUser clarification: ${answer}`;
        continue;
      }
    }
    if (output.status !== "complete") return `${output.status === "paused" ? "PAUSED" : "BLOCKED"}: ${report}`;
    if (
      !["mathematics", "document"].includes(route) &&
      !team.delegated(lead, benchmark ? "teamwork_worker" : undefined)
    )
      return "BLOCKED: no specialist report.";
    if (route === "proof" || route === "optimizer" || route === "lean") {
      const file = string(output.artifact, "artifact");
      const path = resolve(cwd, file);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (
        !info?.isFile() ||
        !info.size ||
        !inside(realpathSync(cwd), realpathSync(path)) ||
        (route === "proof" && basename(path) !== "final_proof.tex")
      )
        return "BLOCKED: missing or invalid deliverable.";
    }
    if (benchmark) {
      const measurements = await benchmark.evaluate();
      if (!measurements.pass || output.artifact === "pristine") {
        request = `${task}\nNo verified improvement yet. Retain the workload and correct the candidate.\n${JSON.stringify(measurements)}`;
        continue;
      }
      output.measurements = measurements;
    }
    const reviewer =
      route === "lean"
        ? team.child(lead, "teamwork_verifier")
        : team.child(route === "light" ? lead : undefined, auditor);
    const candidate = await revision(cwd, signal);
    const audit = parse(
      await team.run(
        reviewer,
        `Verify independently against the original task:\n${task}\nCandidate:\n${JSON.stringify(output)}\n${route === "proof" ? "Require a complete final_proof.tex." : ""} Return JSON only {"pass":boolean,"evidence":"specific checks or objections"}.`,
        { direct: true },
      ),
    );
    const evidence = string(audit.evidence, "evidence");
    if (
      audit.pass === true &&
      !reviewer.worker.failures.has("bash") &&
      (!["lean", "optimizer", "proof"].includes(route) || reviewer.worker.calls.has("bash")) &&
      (route !== "document" || reviewer.worker.calls.size > 0) &&
      candidate === (await revision(cwd, signal))
    )
      return `${report}\n\nVerified: ${evidence}`;
    request = `${task}\nRevisit the candidate. Verification did not pass.\n${report}\n${evidence}`;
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
) {
  const { skip, task: original, unknown } = parameters(input);
  if (!original.trim()) throw new Error("A task is required.");
  if (unknown.length) progress(`Ignored parameters: ${unknown.join(", ")}`);
  const team = new Team(host, dir, signal, progress, record, mask);
  const task = skip ? original : await interview(team, host, original, dir, signal);
  if (!task) return "Interview cancelled; no work dispatched.";
  signal.throwIfAborted();
  atomicWrite(join(dir, "ORIGINAL_REQUEST.md"), task);
  const route = await selectRoute(team, task);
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
        ? await engineering(team, team.child(undefined, routes.general), task, dir, host.cwd, signal)
        : await specialist(team, route, task, dir, host, signal);
    signal.throwIfAborted();
    atomicWrite(join(dir, "handoff.md"), result);
    return `${bounded(result)}\nRun: ${dir}`;
  } finally {
    clearInterval(monitor);
    atomicWrite(join(dir, "roster.json"), report());
  }
}
