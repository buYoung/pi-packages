import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileIn, fileKey } from "../runtime/ownership.ts";
import { atomicWrite, object, parse, string } from "../runtime/values.ts";
import { checkCommand, incomplete } from "./evidence.ts";
import { revision } from "./revision.ts";
import { settle } from "./stages.ts";
import type { Member, Team } from "./team.ts";

function assigned(cwd: string, value: unknown) {
  const name = string(value, "file");
  if (isAbsolute(name)) throw new Error("Expected a project-relative milestone path.");
  return resolve(cwd, fileIn(cwd, name));
}

function independent(cwd: string, files: string[]) {
  const keys = files.map((path) => fileKey(cwd, path)).sort();
  return keys.every(
    (key, i) => !keys.slice(0, i).some((previous) => previous === key || key.startsWith(previous + sep)),
  );
}

function testTarget(cwd: string, path: string) {
  const name = relative(cwd, path).split(sep).join("/");
  return /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|[/.])(?:test_|spec_)|\.(?:test|spec)\.|_(?:test|spec)\.[^/]+$/i.test(
    name,
  );
}

interface Slice {
  task: string;
  files: string[];
  owner: Member;
}

export async function engineering(
  team: Team,
  lead: Member,
  task: string,
  dir: string,
  cwd: string,
  signal: AbortSignal,
) {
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
      `Original request:\n${task}\nSpecification:\n${spec}\nPlan disjoint milestones. Return JSON only {"slices":[{"task":"...","files":["relative/path"]}],"testFiles":["tests/example.test.ts"]}. List only the exact product files needed for each milestone. Use one slice with files:[] if ownership is unclear. List independent test files separately; omit testFiles to reuse existing checks. Do not implement.`,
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
      files: item.files.map((p) => assigned(cwd, p)),
      owner: child("implementer"),
    };
  });
  const paths = slices.flatMap((s) => s.files);
  const parallel = slices.every((s) => s.files.length > 0) && independent(cwd, paths);
  const tests = plan.testFiles ?? [];
  if (!Array.isArray(tests)) throw new Error("Invalid test assignments.");
  const testFiles = tests.map((p) => assigned(cwd, p));
  if (slices.length > 1 && slices.some((s) => !s.files.length))
    throw new Error("Multiple milestones require explicit file assignments.");
  const assignedKeys = new Set(paths.map((p) => fileKey(cwd, p)));
  if (testFiles.some((path) => !testTarget(cwd, path) || assignedKeys.has(fileKey(cwd, path))))
    throw new Error("Independent checks need separate test files.");
  const peers = JSON.stringify(
    slices.map((s) => ({ id: s.owner.worker.id, files: s.files, task: s.task })),
    null,
    2,
  );
  atomicWrite(join(dir, "PEERS.md"), peers);
  const context = `Request:\n${task}\nSpec:\n${spec}\nOwners:\n${peers}`;
  let repairs = "";
  const gateFile = join(dir, "GATE_RESULT.md");
  for (let iteration = 0; iteration <= 32; iteration++) {
    signal.throwIfAborted();
    const runSlice = (s: Slice) =>
      team.run(
        s.owner,
        `${context}\nYour milestone: ${s.task}. Only change your files, never modify independent tests. Use edit/write for changes, not shell commands. For already satisfied or read-only work, inspect the relevant files and report evidence.\n${repairs}`,
        {
          direct: true,
          owns: (p) =>
            s.files.length ? s.files.includes(p) : !testFiles.some((t) => fileKey(cwd, t) === fileKey(cwd, p)),
        },
      );
    const reports: string[] = [];
    if (parallel) reports.push(...(await settle(slices.map(runSlice))));
    else for (const s of slices) reports.push(await runSlice(s));
    const writers = slices.map((s) => s.owner);
    if (
      writers.some(
        (actor, i) =>
          actor.worker.failures.size ||
          incomplete(reports[i]) ||
          (!actor.evidence.writes.size && !actor.evidence.inspected),
      )
    )
      return "BLOCKED: an implementation failed or provided no evidence.";
    const productFiles = [...new Set([...paths, ...writers.flatMap((m) => [...m.evidence.writes.keys()])])];
    const integrated = () =>
      productFiles.every((path) => writers.some((m) => m.evidence.produced(path) || m.evidence.covered(path)));
    if (!integrated()) return "BLOCKED: a milestone file was not produced or inspected.";
    const testReport = await team.run(
      tester,
      `${context}\nPrepare independent checks. Only edit these test files: ${JSON.stringify(testFiles)}. Reuse existing tests if none are assigned. Only prepare checks now; command execution is a separate step.\n${repairs}`,
      { direct: true, owns: (p) => testFiles.includes(p) },
    );
    if (
      tester.worker.failures.size ||
      incomplete(testReport) ||
      !tester.evidence.current() ||
      testFiles.some((p) => !tester.evidence.produced(p) && !tester.evidence.covered(p))
    )
      return "BLOCKED: independent test preparation failed.";
    if (!integrated()) return "BLOCKED: implementation files changed during test preparation.";
    const tracked = [...productFiles, ...testFiles];
    const gate =
      'Return JSON only: {"pass":boolean,"evidence":"specific commands/results or reproducible issues"}. Do not modify files. Fail if evidence is insufficient.';
    const start = await revision(cwd, signal, tracked);
    const testResult = parse(
      await team.run(tester, `Gate 1: Run canonical build and checks on the integrated tree using bash. ${gate}`, {
        direct: true,
        testOnly: true,
      }),
    );
    const verified = (v: Record<string, unknown>) =>
      v.pass === true && typeof v.evidence === "string" && !!v.evidence.trim() && !incomplete(v.evidence);
    const executed = tester.evidence.commands.some(checkCommand) && !tester.worker.failures.size;
    const verdicts = [testResult];
    let inspected = false;
    if (verified(testResult) && executed) {
      const reviewers = [child("reviewer"), child("challenger")];
      const reviews = await settle(
        reviewers.map((actor) =>
          team.run(
            actor,
            `${context}\nGate 2: Independently read the assigned files or run checks on the integrated changes. ${gate}`,
            {
              direct: true,
              testOnly: true,
            },
          ),
        ),
      );
      verdicts.push(...reviews.map(parse));
      inspected = reviewers.every((actor) => actor.evidence.examined(productFiles) && !actor.worker.failures.size);
    }
    const unchanged = start === (await revision(cwd, signal, tracked));
    const result = { iteration, revision: start, unchanged, executed, inspected, passed: false, verdicts };
    const save = () => atomicWrite(gateFile, JSON.stringify(result, null, 2));
    save();
    if (unchanged && executed && inspected && verdicts.every(verified)) {
      const summary = await team.run(
        lead,
        `Checks passed. Summarize delivery, limitations, and evidence, not the process:\n${JSON.stringify({ reports, tests: testReport, verdicts })}`,
        { direct: true, readOnly: true },
      );
      if (incomplete(summary) || lead.worker.failures.size)
        return "BLOCKED: the final report did not confirm delivery.";
      result.unchanged = start === (await revision(cwd, signal, tracked));
      result.passed = result.unchanged;
      save();
      if (result.passed) return summary;
    }
    if (!result.unchanged) {
      repairs = "Inputs changed after integration. Recheck the current files; do not repeat completed edits.";
      continue;
    }
    if (!executed && !tester.worker.failures.has("bash")) return "BLOCKED: no Gate 1 execution evidence.";
    if (verdicts.length === 3 && !inspected && verdicts.every(verified))
      return "BLOCKED: no independent Gate 2 evidence.";
    repairs = `Repair only outstanding findings on the current tree before rechecking. Gate 1 requires actual commands.\n${JSON.stringify(verdicts)}`;
  }
  return `BLOCKED: repair limit reached.\n${repairs}`;
}
