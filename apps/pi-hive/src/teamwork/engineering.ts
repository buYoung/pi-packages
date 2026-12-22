import { lstatSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileIn, fileKey } from "../runtime/ownership.ts";
import { fileVersion } from "../runtime/read-evidence.ts";
import { atomicWrite, bounded, object, parse, string } from "../runtime/values.ts";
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

type PlanMode = "coding" | "research";

interface PlannedSlice {
  task: string;
  files: string[];
  wave: number;
}

interface Slice extends PlannedSlice {
  owner: Member;
}

function parsePlan(plan: Record<string, unknown>, cwd: string) {
  const rawMode = plan.mode ?? "coding";
  if (rawMode !== "coding" && rawMode !== "research") throw new Error('Expected plan mode "coding" or "research".');
  if (!Array.isArray(plan.slices) || !plan.slices.length || plan.slices.length > 16)
    throw new Error("Expected 1–16 milestones.");
  const slices: PlannedSlice[] = plan.slices.map((raw) => {
    const item = object(raw);
    const rawFiles = rawMode === "research" && item.files === undefined ? [] : item.files;
    if (!Array.isArray(rawFiles)) throw new Error("Missing milestone files.");
    const rawWave = item.wave ?? 1;
    if (typeof rawWave !== "number" || !Number.isSafeInteger(rawWave) || rawWave < 1 || rawWave > 8)
      throw new Error("Expected milestone wave 1–8.");
    return {
      task: string(item.task, "task"),
      files: rawFiles.map((p) => assigned(cwd, p)),
      wave: rawWave,
    };
  });
  const paths = slices.flatMap((s) => s.files);
  const tests = plan.testFiles ?? [];
  if (!Array.isArray(tests)) throw new Error("Invalid test assignments.");
  const testFiles = tests.map((p) => assigned(cwd, p));
  const mode: PlanMode = rawMode === "research" && paths.length === 0 && testFiles.length === 0 ? "research" : "coding";
  const disjoint = independent(cwd, paths);
  if (mode === "coding") {
    if (slices.length > 1 && slices.some((s) => !s.files.length))
      throw new Error("Multiple milestones require explicit file assignments.");
    if (slices.length > 1 && !disjoint) throw new Error("Multiple milestones require disjoint file assignments.");
    const assignedKeys = new Set(paths.map((p) => fileKey(cwd, p)));
    if (testFiles.some((path) => !testTarget(cwd, path) || assignedKeys.has(fileKey(cwd, path))))
      throw new Error("Independent checks need separate test files.");
  }
  return { mode, slices, paths, disjoint, testFiles };
}

function topLevelEntries(cwd: string) {
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort();
  } catch {
    return [];
  }
}

function unrootedPaths(cwd: string, paths: string[]) {
  const existing = topLevelEntries(cwd);
  if (!existing.length) return { existing, missingDirs: [] as string[], missingPaths: [] as string[] };
  const missingDirs = new Set<string>();
  const missingPaths: string[] = [];
  for (const abs of paths) {
    const rel = relative(cwd, abs).split(sep).join("/");
    const slash = rel.indexOf("/");
    if (slash < 0) continue;
    const top = rel.slice(0, slash);
    if (!lstatSync(join(cwd, top), { throwIfNoEntry: false })?.isDirectory()) {
      missingDirs.add(top);
      missingPaths.push(rel);
    }
  }
  return { existing, missingDirs: [...missingDirs].sort(), missingPaths };
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectRepairSlices(cwd: string, slices: Slice[], findings: string): Set<number> {
  const all = new Set(slices.map((_, index) => index));
  if (slices.length <= 1 || !findings.trim()) return all;
  const haystack = findings.replaceAll("\\", "/").toLowerCase();
  const matched = new Set<number>();
  for (const [index, slice] of slices.entries()) {
    const id = slice.owner.worker.id.toLowerCase();
    const label = slice.owner.label?.toLowerCase();
    if (haystack.includes(id) || (label && haystack.includes(label))) {
      matched.add(index);
      continue;
    }
    for (const file of slice.files) {
      const rel = relative(cwd, file).split(sep).join("/").toLowerCase();
      const base = basename(file).toLowerCase();
      const relMatch = new RegExp(`(?:^|[^a-z0-9_./-])${escapeRegex(rel)}(?=$|[^a-z0-9_./-])`).test(haystack);
      const baseMatch =
        (base.includes(".") || base.length >= 4) &&
        new RegExp(`(?:^|[^a-z0-9_.-])${escapeRegex(base)}(?=$|[^a-z0-9_.-])`).test(haystack);
      if (relMatch || baseMatch) {
        matched.add(index);
        break;
      }
    }
  }
  return matched.size ? matched : all;
}

function sliceLabel(cwd: string, files: string[], index: number, total: number) {
  if (total <= 1) return undefined;
  const suffix =
    files.length === 1
      ? ` · ${relative(cwd, files[0]).split(sep).join("/").slice(-32)}`
      : files.length > 1
        ? ` · ${files.length} files`
        : "";
  return `implementer #${index + 1}${suffix}`;
}

function researchLabel(index: number, total: number) {
  return total > 1 ? `researcher #${index + 1}` : "researcher";
}

async function runResearch(
  team: Team,
  lead: Member,
  task: string,
  spec: string,
  dir: string,
  cwd: string,
  signal: AbortSignal,
  plannedSlices: PlannedSlice[],
) {
  const child = (name: string, label?: string) => team.child(lead, `teamwork_${name}`, label);
  const totalSlices = plannedSlices.length;
  const slices: Slice[] = plannedSlices.map((slice, index) => ({
    ...slice,
    owner: child("implementer", researchLabel(index, totalSlices)),
  }));
  const peers = JSON.stringify(
    slices.map((s) => ({ id: s.owner.worker.id, wave: s.wave, mode: "research", task: s.task })),
    null,
    2,
  );
  atomicWrite(join(dir, "PEERS.md"), peers);
  const context = `Request:\n${task}\nSpec:\n${spec}\nResearchers:\n${peers}`;
  const gate =
    'Return JSON only: {"pass":boolean,"evidence":"specific citations/checks or reproducible issues"}. Do not modify files. Fail if evidence is insufficient.';
  const verified = (v: Record<string, unknown>) =>
    v.pass === true && typeof v.evidence === "string" && !!v.evidence.trim() && !incomplete(v.evidence);
  const gateFile = join(dir, "GATE_RESULT.md");
  const waveNumbers = [...new Set(slices.map((s) => s.wave))].sort((a, b) => a - b);
  const allowMail = slices.length > 1;
  const mailHint = allowMail
    ? " You may use send_message to share findings or avoid duplicate reads with parallel sibling researchers by conversation ID."
    : "";
  const allInspectedFiles = new Set<string>();
  let repairs = "";
  for (let iteration = 0; iteration <= 3; iteration++) {
    signal.throwIfAborted();
    const reports = new Array<string>(slices.length).fill("");
    const completedWaves: { wave: number; task: string; report: string }[] = [];
    for (const wave of waveNumbers) {
      const waveEntries = slices.map((slice, index) => ({ slice, index })).filter(({ slice }) => slice.wave === wave);
      const priorContext = completedWaves.length ? `\nPrior wave findings:\n${JSON.stringify(completedWaves)}` : "";
      const runSlice = ({ slice: s }: { slice: Slice; index: number }) =>
        team.run(
          s.owner,
          `${context}${priorContext}\nYour research focus (wave ${s.wave}): ${s.task}. Do not edit or write files. Inspect primary sources directly using find, grep, ls, and read. Cite exact file paths, line numbers, symbols, evidence, and remaining uncertainties.${mailHint}\n${repairs}`,
          { direct: true, readOnly: true, allowMail },
        );
      const waveReports =
        waveEntries.length > 1 ? await settle(waveEntries.map(runSlice)) : [await runSlice(waveEntries[0])];
      for (const [offset, entry] of waveEntries.entries()) {
        const report = waveReports[offset];
        reports[entry.index] = report;
        completedWaves.push({ wave: entry.slice.wave, task: entry.slice.task, report: bounded(report, 4000) });
      }
    }
    const researchers = slices.map((s) => s.owner);
    if (
      researchers.some(
        (actor, i) =>
          actor.evidence.hasBlockingFailure ||
          actor.evidence.writes.size > 0 ||
          incomplete(reports[i]) ||
          !actor.evidence.inspected,
      )
    )
      return "BLOCKED: a research slice failed or provided no evidence.";
    for (const actor of researchers) {
      for (const path of actor.evidence.reads.keys()) allInspectedFiles.add(path);
    }
    const inspectedFiles = [...allInspectedFiles];
    const trackedInspected = inspectedFiles.filter((file) => {
      try {
        fileIn(cwd, file);
        return true;
      } catch {
        return false;
      }
    });
    const start = await revision(cwd, signal, trackedInspected);
    const findingsPayload = JSON.stringify(
      slices.map((s, i) => ({ wave: s.wave, task: s.task, report: bounded(reports[i], 6000) })),
    );
    const sourcesList = JSON.stringify(inspectedFiles.map((p) => relative(cwd, p)));
    const reviewer = child("reviewer");
    const challenger = child("challenger");
    const reviewers = [reviewer, challenger];
    const reviews = await settle([
      team.run(
        reviewer,
        `${context}\nInspected files: ${sourcesList}\nResearch findings:\n${findingsPayload}\nGate 2: Independently verify claims, file/line citations, and conclusions against primary sources using find, grep, ls, and read. ${gate}`,
        { direct: true, readOnly: true },
      ),
      team.run(
        challenger,
        `${context}\nInspected files: ${sourcesList}\nResearch findings:\n${findingsPayload}\nGate 2: Independently verify cited sources and probe counterexamples, missed files, edge cases, and unsupported assumptions against primary sources using find, grep, ls, and read. ${gate}`,
        { direct: true, readOnly: true },
      ),
    ]);
    const verdicts = reviews.map(parse);
    team.finishAll(reviewers);
    const inspected = reviewers.every(
      (actor) => actor.evidence.examined(inspectedFiles) && !actor.evidence.hasBlockingAuditFailure,
    );
    const unchanged = start === (await revision(cwd, signal, trackedInspected));
    const result = { iteration, mode: "research", revision: start, unchanged, inspected, passed: false, verdicts };
    const save = () => atomicWrite(gateFile, JSON.stringify(result, null, 2));
    save();
    if (unchanged && inspected && verdicts.every(verified)) {
      const summarizer = team.child(lead, "self", "summary");
      const summary = await team.run(
        summarizer,
        `Original request:\n${task}\nIndependent verification passed. Synthesize a complete, evidence-backed final report citing verified sources, key conclusions, and remaining uncertainties, without narrating internal process:\n${JSON.stringify({ reports, verdicts })}`,
        { direct: true, noTools: true, leanPrompt: true },
      );
      if (incomplete(summary) || summarizer.evidence.hasBlockingFailure)
        return "BLOCKED: the final report did not confirm delivery.";
      result.unchanged = start === (await revision(cwd, signal, trackedInspected));
      result.passed = result.unchanged;
      save();
      if (result.passed) {
        team.finishAll([...researchers, summarizer, lead]);
        return summary;
      }
    }
    if (!result.unchanged) {
      repairs = "Inspected source files changed during verification. Re-read the current files and refresh findings.";
      continue;
    }
    if (!inspected && verdicts.every(verified)) return "BLOCKED: no independent Gate 2 evidence.";
    repairs = `Address only outstanding verification findings by re-checking primary sources with find, grep, ls, and read.\n${JSON.stringify(verdicts)}`;
  }
  return `BLOCKED: research verification limit reached.\n${repairs}`;
}

export async function engineering(
  team: Team,
  lead: Member,
  task: string,
  dir: string,
  cwd: string,
  signal: AbortSignal,
) {
  const child = (name: string, label?: string) => team.child(lead, `teamwork_${name}`, label);
  const miner = child("spec_miner");
  let tester: Member | undefined;
  let gateRunner: Member | undefined;
  const pathRule = `Working directory: ${cwd}. Every file path must be relative to this working directory (include any monorepo package prefix such as apps/<pkg>/...).`;
  let spec = await team.run(
    miner,
    `Original request:\n${task}\n${pathRule}\nDraft a focused implementation and acceptance specification. Inspect relevant files using find, grep, ls, and read. If the request is pure investigation, audit, or architecture analysis requiring zero file edits, state that clearly and partition read-only research areas; otherwise identify exact working-directory-relative file paths and group independent modules or files into disjoint ownership units, separating shared entrypoints or wiring files from leaf modules. Do not edit.`,
    { direct: true },
  );
  for (let round = 0; ; round++) {
    const specReviewer = child("spec_reviewer");
    const audit = await team.run(
      specReviewer,
      `Original request:\n${task}\nSpecification:\n${spec}\nReturn JSON only {"pass":true,"findings":"..."}.`,
      { direct: true },
    );
    team.finish(specReviewer);
    if (parse(audit).pass === true) break;
    if (round >= 3) return `BLOCKED: specification rejected. ${audit}`;
    spec = await team.run(miner, `Revise the specification only. Address these findings:\n${audit}`, { direct: true });
  }
  team.finish(miner);
  atomicWrite(join(dir, "SPEC.md"), spec);
  let parsed = parsePlan(
    parse(
      await team.run(
        lead,
        `Original request:\n${task}\n${pathRule}\nSpecification:\n${spec}\nPlan disjoint milestones. Set "mode":"research" ONLY when the request is pure investigation, architecture review, audit, or analysis that requires zero file edits (plan 2–8 parallel read-only focus slices with files:[] and omit testFiles). Set "mode":"coding" (default) for any implementation, fix, refactor, or file-producing task. Disjoint slices in the same wave run in parallel. For coding, maximize parallelism by splitting independent modules, files, or layers into 2–8 slices with explicit disjoint project-relative files whenever the task touches multiple files. If a shared entrypoint or wiring file depends on outputs from earlier slices, assign it a later integer wave (1–8, default 1) so wave 1 runs in parallel before wave 2 integrates. Only use a single slice when the change is genuinely confined to one tightly coupled unit or file (use files:[] only if single-slice ownership cannot be enumerated). Return JSON only {"mode":"coding","slices":[{"task":"...","files":["relative/path"],"wave":1}],"testFiles":["tests/example.test.ts"]}. List only the exact product files needed for each coding milestone. List independent test files separately; omit testFiles to reuse existing checks. Do not implement.`,
        { direct: true, noTools: true, leanPrompt: true },
      ),
    ),
    cwd,
  );
  const check = unrootedPaths(cwd, [...parsed.paths, ...parsed.testFiles]);
  if (check.missingDirs.length) {
    const planner = team.child(lead, "self", "plan repair");
    parsed = parsePlan(
      parse(
        await team.run(
          planner,
          `Original request:\n${task}\nSpecification:\n${spec}\nThe planned paths reference top-level directories that do not exist under ${cwd}: ${JSON.stringify(check.missingDirs)} (paths: ${JSON.stringify(check.missingPaths)}). Existing top-level entries in ${cwd}: ${JSON.stringify(check.existing.slice(0, 40))}. ${pathRule} Verify exact paths with find, grep, ls, and read if needed and return the corrected JSON plan in the same format (keep a missing top-level directory only if you intentionally plan to create a brand-new top-level directory directly under ${cwd}). Do not implement.`,
          { direct: true, readOnly: true },
        ),
      ),
      cwd,
    );
    team.finish(planner);
  }
  team.finish(lead);
  if (parsed.mode === "research") {
    return runResearch(team, lead, task, spec, dir, cwd, signal, parsed.slices);
  }
  const { paths, disjoint, testFiles } = parsed;
  const totalSlices = parsed.slices.length;
  const slices: Slice[] = parsed.slices.map((slice, index) => ({
    ...slice,
    owner: child("implementer", sliceLabel(cwd, slice.files, index, totalSlices)),
  }));
  const parallel = slices.every((s) => s.files.length > 0) && disjoint;
  const peers = JSON.stringify(
    slices.map((s) => ({ id: s.owner.worker.id, wave: s.wave, files: s.files, task: s.task })),
    null,
    2,
  );
  atomicWrite(join(dir, "PEERS.md"), peers);
  const context = `Request:\n${task}\nSpec:\n${spec}\nOwners:\n${peers}`;
  let repairs = "";
  const gateFile = join(dir, "GATE_RESULT.md");
  const confirmedProducts = new Map<string, string>();
  const confirmedTests = new Map<string, string>();
  const lastReports = new Array<string>(slices.length).fill("");
  const waveNumbers = [...new Set(slices.map((s) => s.wave))].sort((a, b) => a - b);
  for (let iteration = 0; iteration <= 32; iteration++) {
    signal.throwIfAborted();
    const reports = [...lastReports];
    const targetSlices =
      iteration > 0 ? selectRepairSlices(cwd, slices, repairs) : new Set(slices.map((_, index) => index));
    const completedWaves: { wave: number; task: string; files: string[]; report: string }[] = [];
    for (const wave of waveNumbers) {
      const waveEntries = slices.map((slice, index) => ({ slice, index })).filter(({ slice }) => slice.wave === wave);
      const activeEntries = waveEntries.filter(({ index }) => targetSlices.has(index));
      const allowMail = parallel && waveEntries.length > 1;
      const priorContext = completedWaves.length ? `\nPrior wave outputs:\n${JSON.stringify(completedWaves)}` : "";
      const repairHint =
        iteration > 0
          ? "\nOn repair iterations, if none of the findings apply to your files and they are already intact, confirm briefly without unnecessary edits."
          : "";
      const mailHint = allowMail
        ? " You may use send_message to coordinate interfaces with parallel sibling slices by conversation ID."
        : "";
      const runSlice = ({ slice: s }: { slice: Slice; index: number }) => {
        const singleUnrestricted = slices.length === 1 && s.files.length === 0 && testFiles.length === 0;
        const toolRule = singleUnrestricted
          ? "Use edit/write for changes, not shell redirection. You may run checks with bash when permitted."
          : "Only change your files, never modify independent tests. Use edit/write for changes, not shell commands.";
        return team.run(
          s.owner,
          `${context}${priorContext}\nYour milestone (wave ${s.wave}): ${s.task}. ${toolRule}${mailHint} For already satisfied or read-only work, inspect the relevant files and report evidence.${repairHint}\n${repairs}`,
          {
            direct: true,
            allowMail,
            owns: singleUnrestricted
              ? undefined
              : (p) =>
                  s.files.length ? s.files.includes(p) : !testFiles.some((t) => fileKey(cwd, t) === fileKey(cwd, p)),
          },
        );
      };
      const waveReports =
        parallel && activeEntries.length > 1
          ? await settle(activeEntries.map(runSlice))
          : await (async () => {
              const out: string[] = [];
              for (const entry of activeEntries) out.push(await runSlice(entry));
              return out;
            })();
      const reportByIndex = new Map<number, string>();
      for (const [offset, entry] of activeEntries.entries()) {
        const report = waveReports[offset];
        reports[entry.index] = report;
        lastReports[entry.index] = report;
        reportByIndex.set(entry.index, report);
      }
      for (const entry of waveEntries) {
        const report = reportByIndex.get(entry.index) ?? reports[entry.index];
        completedWaves.push({
          wave: entry.slice.wave,
          task: entry.slice.task,
          files: entry.slice.files.map((p) => relative(cwd, p)),
          report: bounded(report, 4000),
        });
      }
    }
    const writers = slices.map((s) => s.owner);
    const unchangedConfirmed = (files: string[]) =>
      iteration > 0 &&
      files.length > 0 &&
      files.every((p) => {
        const prior = confirmedProducts.get(p);
        return prior !== undefined && prior === fileVersion(p);
      });
    if (
      writers.some((actor, i) => {
        const owned = slices[i].files.length
          ? slices[i].files
          : slices.length === 1
            ? [...confirmedProducts.keys()]
            : [];
        return (
          actor.evidence.hasBlockingFailure ||
          !actor.evidence.current() ||
          incomplete(reports[i]) ||
          (!actor.evidence.writes.size && !actor.evidence.inspected && !unchangedConfirmed(owned))
        );
      })
    )
      return "BLOCKED: an implementation failed or provided no evidence.";
    const productFiles = [
      ...new Set([...paths, ...confirmedProducts.keys(), ...writers.flatMap((m) => [...m.evidence.writes.keys()])]),
    ];
    for (const path of productFiles) {
      if (writers.some((m) => m.evidence.writes.has(path) && !m.evidence.produced(path))) {
        confirmedProducts.delete(path);
        continue;
      }
      if (writers.some((m) => m.evidence.produced(path) || m.evidence.covered(path))) {
        const version = fileVersion(path);
        if (version) confirmedProducts.set(path, version);
      }
    }
    const integrated = () =>
      writers.every((m) => m.evidence.current()) &&
      productFiles.every((path) => {
        const version = fileVersion(path);
        if (!version) return false;
        if (writers.some((m) => m.evidence.writes.has(path) && !m.evidence.produced(path))) return false;
        return (
          writers.some((m) => m.evidence.produced(path) || m.evidence.covered(path)) ||
          (iteration > 0 && confirmedProducts.get(path) === version)
        );
      });
    if (!integrated()) return "BLOCKED: a milestone file was not produced or inspected.";
    const postImplVersions = new Map(productFiles.map((path) => [path, fileVersion(path)]));
    let testReport = "Reusing existing tests.";
    if (testFiles.length > 0) {
      tester ??= child("test_writer");
      const testWriter = tester;
      testReport = await team.run(
        testWriter,
        `${context}\nPrepare independent checks. Only edit these test files: ${JSON.stringify(testFiles)}. Only prepare checks now; command execution is a separate step.\n${repairs}`,
        { direct: true, owns: (p) => testFiles.includes(p) },
      );
      for (const path of testFiles) {
        if (testWriter.evidence.writes.has(path) && !testWriter.evidence.produced(path)) {
          confirmedTests.delete(path);
          continue;
        }
        if (testWriter.evidence.produced(path) || testWriter.evidence.covered(path)) {
          const version = fileVersion(path);
          if (version) confirmedTests.set(path, version);
        }
      }
      const testsReady = testFiles.every((path) => {
        const version = fileVersion(path);
        if (!version) return false;
        return (
          testWriter.evidence.produced(path) ||
          testWriter.evidence.covered(path) ||
          (iteration > 0 && confirmedTests.get(path) === version)
        );
      });
      if (
        testWriter.evidence.hasBlockingFailure ||
        incomplete(testReport) ||
        !testWriter.evidence.current() ||
        !testsReady
      )
        return "BLOCKED: independent test preparation failed.";
      if (productFiles.some((path) => fileVersion(path) !== postImplVersions.get(path)))
        return "BLOCKED: implementation files changed during test preparation.";
    }
    const tracked = [...productFiles, ...testFiles];
    const gate =
      'Return JSON only: {"pass":boolean,"evidence":"specific commands/results or reproducible issues"}. Do not modify files. Fail if evidence is insufficient.';
    const start = await revision(cwd, signal, tracked);
    gateRunner ??= child("test_writer", "test_runner · gate 1");
    const testResult = parse(
      await team.run(
        gateRunner,
        `${context}\nTest files: ${JSON.stringify(testFiles)}\nGate 1: Run canonical build and checks on the integrated tree using bash. ${gate}`,
        {
          direct: true,
          testOnly: true,
        },
      ),
    );
    const verified = (v: Record<string, unknown>) =>
      v.pass === true && typeof v.evidence === "string" && !!v.evidence.trim() && !incomplete(v.evidence);
    const executed = gateRunner.evidence.commands.some(checkCommand) && !gateRunner.evidence.hasBlockingFailure;
    const verdicts = [testResult];
    let inspected = false;
    if (verified(testResult) && executed) {
      const reviewer = child("reviewer");
      const challenger = child("challenger");
      const reviewers = [reviewer, challenger];
      const reviews = await settle([
        team.run(
          reviewer,
          `${context}\nGate 2: Independently read the assigned files and affected callers to review correctness, contracts, and regressions. Use find, grep, ls, and read for file inspection and avoid rerunning full builds already verified in Gate 1. ${gate}`,
          {
            direct: true,
            testOnly: true,
          },
        ),
        team.run(
          challenger,
          `${context}\nGate 2: Independently probe edge cases, error paths, boundaries, and negative cases on the integrated changes. Use find, grep, ls, and read for file inspection and keep bash checks focused and repeatable. ${gate}`,
          {
            direct: true,
            testOnly: true,
          },
        ),
      ]);
      verdicts.push(...reviews.map(parse));
      team.finishAll(reviewers);
      inspected = reviewers.every(
        (actor) => actor.evidence.examined(productFiles) && !actor.evidence.hasBlockingAuditFailure,
      );
    }
    const unchanged = start === (await revision(cwd, signal, tracked));
    const result = { iteration, revision: start, unchanged, executed, inspected, passed: false, verdicts };
    const save = () => atomicWrite(gateFile, JSON.stringify(result, null, 2));
    save();
    if (unchanged && executed && inspected && verdicts.every(verified)) {
      const summarizer = team.child(lead, "self", "summary");
      const summary = await team.run(
        summarizer,
        `Original request:\n${task}\nChecks passed. Summarize delivery, limitations, and evidence, not the process:\n${JSON.stringify({ reports, tests: testReport, verdicts })}`,
        { direct: true, noTools: true, leanPrompt: true },
      );
      if (incomplete(summary) || summarizer.evidence.hasBlockingFailure)
        return "BLOCKED: the final report did not confirm delivery.";
      result.unchanged = start === (await revision(cwd, signal, tracked));
      result.passed = result.unchanged;
      save();
      if (result.passed) {
        team.finishAll([...writers, tester, gateRunner, summarizer, lead]);
        return summary;
      }
    }
    if (!result.unchanged) {
      repairs = "Inputs changed after integration. Recheck the current files; do not repeat completed edits.";
      continue;
    }
    if (!executed && !gateRunner.evidence.hasFailedCommand) return "BLOCKED: no Gate 1 execution evidence.";
    if (verdicts.length === 3 && !inspected && verdicts.every(verified))
      return "BLOCKED: no independent Gate 2 evidence.";
    repairs = `Repair only outstanding findings on the current tree before rechecking. Gate 1 requires actual commands.\n${JSON.stringify(verdicts)}`;
  }
  return `BLOCKED: repair limit reached.\n${repairs}`;
}
