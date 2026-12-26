import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "./boost-evidence.ts";
import { preferences, type Selection } from "./models/preferences.ts";
import { filePaths } from "./runtime/file-input.ts";
import { builtin, type Mask, maskedError } from "./runtime/masking.ts";
import {
  type Action,
  type ModelLevels,
  modelKey,
  modelOf,
  type RecordUsage,
  Worker,
  type WorkerEvents,
} from "./runtime/model.ts";
import { fileIn, fileKey } from "./runtime/ownership.ts";
import type { RunObserver } from "./runtime/run-observer.ts";
import { type Access, forbidsShell, hostTools, type ToolRegistry } from "./runtime/tools.ts";
import { atomicWrite, bounded, digest, object, parse, schema, string, text } from "./runtime/values.ts";

const runFile = promisify(execFile);
// Match Teamwork's 40-minute turn deadline (two heartbeat intervals).
const BOOST_HEARTBEAT_MS = 20 * 60000;

interface Scope {
  files?: string[];
  checks?: string[];
  registry?: ToolRegistry;
  // A Git worktree of the session's repository. Defaults to the session directory.
  cwd?: string;
  // A direct mention supplies constraints, not a second assignment.
  mention?: string;
}

interface RoundRecord {
  round: number;
  role: string;
  id: string;
  parentId?: string;
  digest: string;
  tools: string[];
  writes: string[];
}

interface DispatchedWorker {
  worker: Worker;
  name: string;
  readOnly: boolean;
  files: string[];
  keys: string[];
  busy: boolean;
}

interface SubWorkerSpec {
  name: string;
  task: string;
  readOnly: boolean;
  files: string[];
  keys: string[];
  existing?: DispatchedWorker;
}

type SubWorkerOutcome =
  | { ok: true; spec: SubWorkerSpec; sub: Worker; report: string; writes: string[]; tools: string[] }
  | { ok: false; spec: SubWorkerSpec; sub?: Worker; writes: string[]; tools: string[]; error: unknown };

const slugPattern = /^[a-z0-9][a-z0-9_-]{0,23}$/;

// Narrow the tools before either pass or the verifier sees them. Pi still
// handles approvals and executes every allowed call in the parent session.
function scopedTools(
  host: ExtensionToolContext,
  access: Access,
  scope: Scope,
  owns?: (path: string) => boolean,
): Action[] {
  const cwd = scope.cwd ?? host.cwd;
  const files = scope.files && new Set(scope.files.map((path) => resolve(cwd, path)));
  const tools = hostTools(host, access, cwd, owns, files ? undefined : scope.registry);
  return tools
    .filter((tool) => {
      if (files) return ["read", "edit", "write"].includes(tool.name);
      return tool.name !== "bash" || !!scope.checks?.length;
    })
    .map((tool) => {
      const description =
        tool.name === "bash" && scope.checks?.length
          ? `${tool.description ? `${tool.description}\n` : ""}Allowed commands (exact string match only; no pipes, redirections, cd, &&, git, or wc): ${JSON.stringify(scope.checks)}.`
          : tool.description;
      return {
        ...tool,
        description,
        async run(input, ...rest) {
          if (files && filePaths(tool.name, input).some((path) => !files.has(resolve(cwd, path))))
            throw new Error("File is outside the scope of this Boost request.");
          if (tool.name === "bash" && (typeof input.command !== "string" || !scope.checks?.includes(input.command)))
            throw new Error(
              `Command is outside the scope of this Boost request. Exact string match required; allowed commands: ${JSON.stringify(scope.checks ?? [])}.`,
            );
          return tool.run(input, ...rest);
        },
      };
    });
}

function addDisjointKey(batchKeys: Set<string>, key: string, rel: string) {
  for (const other of batchKeys) {
    if (other === key || other.startsWith(key + sep) || key.startsWith(other + sep))
      throw new Error(`Overlapping file assignment: ${rel}`);
  }
  batchKeys.add(key);
}

function parseDispatchBatch(
  rawWorkers: unknown,
  coding: boolean,
  cwd: string,
  subWorkers: ReadonlyMap<string, DispatchedWorker>,
  scopeFiles?: Set<string>,
): SubWorkerSpec[] {
  if (!Array.isArray(rawWorkers) || rawWorkers.length < 1 || rawWorkers.length > 8)
    throw new Error("Expected 1 to 8 workers per dispatch.");
  const names = new Set<string>();
  const batchKeys = new Set<string>();
  const seenConversations = new Set<string>();
  return rawWorkers.map((entry) => {
    const item = object(entry);
    const conversationId =
      item.conversationId === undefined ? undefined : string(item.conversationId, "conversationId").trim();
    let existing: DispatchedWorker | undefined;
    if (conversationId !== undefined) {
      existing = subWorkers.get(conversationId);
      if (!existing) throw new Error(`Unknown sub-worker conversationId: ${conversationId}`);
      if (seenConversations.has(conversationId))
        throw new Error(`Duplicate conversationId in dispatch: ${conversationId}`);
      if (existing.busy) throw new Error(`Sub-worker ${conversationId} is already busy.`);
      seenConversations.add(conversationId);
    }
    const name = item.name === undefined && existing ? existing.name : string(item.name, "name").trim();
    if (!slugPattern.test(name))
      throw new Error(`Invalid worker name: ${name}. Use lowercase letters, digits, hyphens, or underscores.`);
    if (names.has(name)) throw new Error(`Duplicate worker name in dispatch: ${name}`);
    names.add(name);
    const task = string(item.task, "task").trim();
    if (existing) {
      if (existing.readOnly) {
        if (item.files !== undefined && (!Array.isArray(item.files) || item.files.length > 0))
          throw new Error(`Cannot assign writable files to read-only sub-worker ${conversationId}.`);
        return { name, task, readOnly: true, files: [], keys: [], existing };
      }
      if (item.files === undefined) {
        for (let i = 0; i < existing.keys.length; i++) addDisjointKey(batchKeys, existing.keys[i], existing.files[i]);
        return { name, task, readOnly: false, files: [...existing.files], keys: [...existing.keys], existing };
      }
      if (!Array.isArray(item.files) || !item.files.length)
        throw new Error(
          `Cannot clear writable files on existing sub-worker ${conversationId}; omit files to keep them.`,
        );
      const allowedKeys = new Set(existing.keys);
      const files: string[] = [];
      const keys: string[] = [];
      for (const rawPath of item.files) {
        const value = string(rawPath, "file").trim();
        if (isAbsolute(value) || value.includes("\0"))
          throw new Error(`Expected a project-relative file path for worker ${name}: ${value}`);
        const rel = fileIn(cwd, value);
        const abs = resolve(cwd, rel);
        if (scopeFiles && !scopeFiles.has(abs))
          throw new Error(`File is outside the scope of this Boost request: ${rel}`);
        const key = fileKey(cwd, rel);
        if (!allowedKeys.has(key))
          throw new Error(`Cannot expand file ownership on existing sub-worker ${conversationId}: ${rel}`);
        addDisjointKey(batchKeys, key, rel);
        files.push(rel);
        keys.push(key);
      }
      return { name, task, readOnly: false, files, keys, existing };
    }
    if (!coding) return { name, task, readOnly: true, files: [], keys: [] };
    if (item.files === undefined || (Array.isArray(item.files) && item.files.length === 0))
      return { name, task, readOnly: true, files: [], keys: [] };
    if (!Array.isArray(item.files)) throw new Error(`Expected an array of relative file paths for worker ${name}.`);
    const files: string[] = [];
    const keys: string[] = [];
    for (const rawPath of item.files) {
      const value = string(rawPath, "file").trim();
      if (isAbsolute(value) || value.includes("\0"))
        throw new Error(`Expected a project-relative file path for worker ${name}: ${value}`);
      const rel = fileIn(cwd, value);
      const abs = resolve(cwd, rel);
      if (scopeFiles && !scopeFiles.has(abs))
        throw new Error(`File is outside the scope of this Boost request: ${rel}`);
      const key = fileKey(cwd, rel);
      addDisjointKey(batchKeys, key, rel);
      files.push(rel);
      keys.push(key);
    }
    return { name, task, readOnly: false, files, keys };
  });
}

async function diffSummary(cwd: string, files: string[], mask: Mask, signal: AbortSignal): Promise<string> {
  if (!files.length || !existsSync(join(cwd, ".git"))) return "";
  try {
    const { stdout } = await runFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "diff", "--stat", "--", ...files],
      { cwd, signal, timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    );
    const summary = stdout.trim();
    return summary ? bounded(mask.text(summary), 4000) : "";
  } catch {
    signal.throwIfAborted();
    return "";
  }
}

export async function boost(
  host: ExtensionToolContext,
  task: string,
  route: "DeepCoder" | "DeepInvestigator",
  directory: string,
  signal: AbortSignal,
  progress: (event: string) => void,
  record?: RecordUsage,
  mask?: Mask,
  scope: Scope = {},
  modelLevels?: ModelLevels,
  events?: WorkerEvents,
  observer?: RunObserver,
) {
  observer?.onRoute?.(route);
  const coding = route === "DeepCoder";
  if (scope.checks && (forbidsShell(task) || (scope.mention !== undefined && forbidsShell(scope.mention))))
    scope = { ...scope, checks: undefined };
  const cwd = scope.cwd ?? host.cwd;
  const sessionDir = join(directory, "sessions");
  const effectiveMask = mask ?? builtin;
  const scopeFiles = scope.files && new Set(scope.files.map((path) => resolve(cwd, path)));
  const evidence = new BoostEvidence(cwd, mask, scope.checks);
  const { resolve: choice } = preferences(host);
  const options = {
    host,
    events,
    cwd: scope.cwd,
    directory: sessionDir,
    record,
    mask,
    model: modelOf(host),
    modelLevels,
    heartbeatMs: BOOST_HEARTBEAT_MS,
    onToolFailure: (call: ToolCall) => evidence.failedCall(call.name, call.arguments),
  };
  const registered = new Set<string>();
  const registerWorker = (worker: Worker, label: string, parentId?: string) => {
    if (!observer || registered.has(worker.id)) return;
    registered.add(worker.id);
    observer.onWorkerCreated({
      id: worker.id,
      role: worker.options.role,
      label,
      parentId,
      model: modelKey(worker.options.model),
      thinkingLevel: worker.options.thinkingLevel,
      cwd,
      sessionDir,
      sessionFile: worker.session.getSessionFile(),
    });
  };
  const makeWorker = (config: {
    role: string;
    label: string;
    instructions: string;
    selection?: Selection;
    progressLabel?: string;
    parentId?: string;
    deferRegister?: boolean;
  }) => {
    const display = config.progressLabel ?? config.label;
    let worker!: Worker;
    worker = new Worker({
      ...options,
      ...config.selection,
      role: config.role,
      instructions: config.instructions,
      onProgress: (tool) => progress(`${route} · ${display} · ${tool}`),
      onEvent: observer ? (event) => observer.onWorkerEvent(worker.id, event) : undefined,
    });
    if (!config.deferRegister) registerWorker(worker, config.label, config.parentId);
    return worker;
  };
  const canCheck = coding && !scope.files && !!scope.checks?.length;
  const checks = canCheck
    ? "Run only the exact checks listed in the bash description. Use file tools for inspection."
    : "Use no shell commands.";
  const dispatch =
    scope.mention === undefined
      ? `The parent invoked boost_run for ${route}.`
      : `The parent assigned this ${route} task. Original message, quoted only for its constraints: ${JSON.stringify(scope.mention)}.`;
  const permissions = `${dispatch} Respect the user's scope and verification limits. ${checks}`;
  const check = makeWorker({
    role: "Boost verifier",
    label: "Verifier",
    selection: choice("boost.verifier"),
    deferRegister: true,
    instructions: `${permissions} Verify the work independently with tools. Do not edit or approve unverified work. If constraints prevent verification or retries, set blocked=true and explain why in remaining. Return only JSON: {"complete":boolean,"blocked":boolean,"summary":string,"remaining":string}.`,
  });
  const coordinator = makeWorker({
    role: route,
    label: "Coordinator",
    selection: choice("boost.coordinator"),
    deferRegister: true,
    instructions: `${dispatch} Identify remaining risks for the verifier. Do not perform the task. Report worker failures as failures.`,
  });
  const canDispatch = !coding || !scope.files || scope.files.length >= 2;
  const workerRole = coding
    ? [
        "Implement changes with edit/write, not shell commands.",
        canDispatch &&
          "Handle tightly coupled changes directly. For independent files or modules, inspect the workspace or send read-only scouts, then use dispatch_workers for 2–8 writers with disjoint files. Own shared contracts, integration and final verification.",
        "Run permitted checks and report changed files, results and limitations.",
      ]
        .filter(Boolean)
        .join(" ")
    : "Investigate without editing. Inspect original sources. For independent areas or hypotheses, use dispatch_workers for 2–8 parallel researchers. Cross-check findings and report evidence, alternatives and uncertainties.";
  const actions = () => scopedTools(host, coding ? "write" : "read", scope);
  const rounds: RoundRecord[] = [];
  const subWorkers = new Map<string, DispatchedWorker>();
  const saveRun = () =>
    atomicWrite(
      join(directory, "run.json"),
      JSON.stringify({ route, coordinator: coordinator.id, verifier: check.id, rounds }, null, 2),
    );
  const activity = () =>
    JSON.stringify(rounds.map(({ round, role, tools, writes }) => ({ round, role, tools, writes })));
  const dispatchAction = (round: number, label: "WorkerL0" | "ImprovementWorker", parentWorker: Worker): Action => {
    const usedSlugs = new Map<string, number>();
    const itemSchema = schema(
      {
        name: { ...text, description: "Unique lowercase slug. Optional with conversationId." },
        task: { ...text, description: "Self-contained assignment." },
        ...(coding
          ? {
              files: {
                type: "array",
                items: text,
                description:
                  "Exclusive project-relative paths. Omit or pass [] for a new read-only worker. Omit on follow-up to keep ownership.",
              },
            }
          : {}),
        conversationId: { ...text, description: "Continue a previous worker's conversation." },
      },
      ["task"],
    );
    const access = !coding
      ? "All workers are read-only."
      : canCheck
        ? "Writers may run the exact permitted checks."
        : "Workers have no shell access.";
    return {
      name: "dispatch_workers",
      description: `Dispatch 1–8 workers in parallel. Batch independent assignments in one call per wave. ${access}`,
      parameters: schema(
        {
          workers: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: itemSchema,
          },
        },
        ["workers"],
      ),
      async run(input, runSignal) {
        runSignal.throwIfAborted();
        const specs = parseDispatchBatch(input.workers, coding, cwd, subWorkers, scopeFiles);
        for (const spec of specs) {
          if (spec.existing) spec.existing.busy = true;
        }
        const subSelection = choice("boost.worker");
        const outcomes = await Promise.all(
          specs.map(async (spec): Promise<SubWorkerOutcome> => {
            let sub: Worker | undefined = spec.existing?.worker;
            const subWrites = new Set<string>();
            try {
              runSignal.throwIfAborted();
              const count = (usedSlugs.get(spec.name) ?? 0) + 1;
              usedSlugs.set(spec.name, count);
              const fileSlug = count === 1 ? spec.name : `${spec.name}-${count}`;
              progress(`${route} · round ${round} · ${spec.name}`);
              if (!sub) {
                const subRole = spec.readOnly ? "DeepInvestigatorWorker" : "DeepCoderWorker";
                const subInstructions = spec.readOnly
                  ? `${dispatch} Respect the user's constraints. Inspect original sources without editing or using the shell. Cite paths, evidence and uncertainties.`
                  : `${permissions} Use edit/write only on these files: ${JSON.stringify(spec.files)}. Report changes, checks and limitations.`;
                sub = makeWorker({
                  role: subRole,
                  label: spec.name,
                  selection: subSelection,
                  progressLabel: spec.name,
                  parentId: parentWorker.id,
                  instructions: subInstructions,
                });
                const recordEntry: DispatchedWorker = {
                  worker: sub,
                  name: spec.name,
                  readOnly: spec.readOnly,
                  files: [...spec.files],
                  keys: [...spec.keys],
                  busy: true,
                };
                spec.existing = recordEntry;
                subWorkers.set(sub.id, recordEntry);
              }
              const ownedKeys = new Set(spec.keys);
              const owns = spec.readOnly
                ? undefined
                : (target: string) => {
                    try {
                      return ownedKeys.has(fileKey(cwd, fileIn(cwd, target)));
                    } catch {
                      return false;
                    }
                  };
              const subAccess: Access = spec.readOnly ? "read" : canCheck ? "write" : "files";
              const subActions = () => evidence.observe(scopedTools(host, subAccess, scope, owns), false, subWrites);
              const report = await sub.ask(spec.task, subActions, runSignal);
              observer?.onWorkerState?.(sub.id, "done");
              atomicWrite(join(directory, `${round}-${label}-${fileSlug}.md`), report);
              return {
                ok: true,
                spec,
                sub,
                report,
                writes: [...subWrites],
                tools: [...sub.calls],
              };
            } catch (error) {
              return {
                ok: false,
                spec,
                sub,
                writes: [...subWrites],
                tools: sub ? [...sub.calls] : [],
                error,
              };
            } finally {
              if (spec.existing) spec.existing.busy = false;
            }
          }),
        );
        runSignal.throwIfAborted();
        const results: Record<string, unknown>[] = [];
        let failures = 0;
        for (const outcome of outcomes) {
          if (outcome.ok) {
            const { spec, sub, report, writes, tools } = outcome;
            rounds.push({
              round,
              role: `${label}:${spec.name}`,
              id: sub.id,
              parentId: parentWorker.id,
              digest: digest(report),
              tools,
              writes,
            });
            results.push({
              name: spec.name,
              id: sub.id,
              conversationId: sub.id,
              status: "ok",
              ...(coding ? { files: spec.files, writes } : {}),
              tools,
              report: bounded(report, 8000),
            });
          } else {
            failures++;
            const { spec, sub, writes, tools, error } = outcome;
            const errorMessage = maskedError(effectiveMask, error);
            if (sub && writes.length) {
              rounds.push({
                round,
                role: `${label}:${spec.name}`,
                id: sub.id,
                parentId: parentWorker.id,
                digest: digest(errorMessage),
                tools,
                writes,
              });
            }
            results.push({
              name: spec.name,
              id: sub?.id,
              conversationId: sub?.id,
              status: "failed",
              ...(coding ? { files: spec.files, writes } : {}),
              error: errorMessage,
            });
          }
        }
        saveRun();
        if (failures === outcomes.length) {
          throw new Error(
            `All dispatched workers failed: ${results.map((r) => `${String(r.name)}: ${String(r.error)}`).join("; ")}`,
          );
        }
        return results;
      },
    };
  };
  const finishControlWorkers = () => {
    if (registered.has(coordinator.id)) observer?.onWorkerState?.(coordinator.id, "done");
    if (registered.has(check.id)) observer?.onWorkerState?.(check.id, "done");
  };
  let remaining = "";
  for (let round = 1; round <= 4; round++) {
    signal.throwIfAborted();
    const work = remaining ? `${task}\n\nAdditional context from verification:\n${remaining}` : task;
    const step = async (label: "WorkerL0" | "ImprovementWorker", instructions: string, input: string) => {
      progress(`${route} · round ${round} · ${label}`);
      const worker = makeWorker({
        role: route + label,
        label: round > 1 ? `${label} (r${round})` : label,
        selection: choice(label === "WorkerL0" ? "boost.worker" : "boost.improvement"),
        progressLabel: `round ${round} · ${label}`,
        instructions: `${permissions} ${instructions}`,
      });
      const writes = new Set<string>();
      const dispatchTools = canDispatch ? [dispatchAction(round, label, worker)] : [];
      const workerActions = () => [...evidence.observe(actions(), false, writes), ...dispatchTools];
      const report = await worker.ask(input, workerActions, signal);
      observer?.onWorkerState?.(worker.id, "done");
      atomicWrite(join(directory, `${round}-${label}.md`), report);
      rounds.push({
        round,
        role: label,
        id: worker.id,
        digest: digest(report),
        tools: [...worker.calls],
        writes: [...writes],
      });
      saveRun();
      return report;
    };
    const first = await step("WorkerL0", workerRole, work);
    const changed = coding ? evidence.changedFiles() : [];
    const diffStat = coding ? await diffSummary(cwd, changed, effectiveMask, signal) : "";
    const checksNote =
      coding && evidence.allChecksPassed()
        ? "Checks passed after the latest edits. Rerun only if you change files."
        : "";
    const diffSection = [
      changed.length ? `Changed files: ${JSON.stringify(changed)}` : "",
      diffStat ? `Diff summary (tracked files):\n${diffStat}` : "",
      checksNote,
    ]
      .filter(Boolean)
      .join("\n");
    const review =
      canDispatch && changed.length >= 2
        ? "First use dispatch_workers for 2 parallel read-only adversarial critics (files: []) in one batch. One checks contracts, regressions and callers; the other checks edge cases, errors and security."
        : "Inspect the changed file and affected callers for edge cases and missing requirements.";
    const improvementInstructions = coding
      ? `${review} Fix confirmed defects with edit/write. Run permitted checks only if you change files or checks have not passed. Report the final result.`
      : `${workerRole} Test the previous conclusions against counterexamples and correct unsupported claims.`;
    const improved = await step(
      "ImprovementWorker",
      improvementInstructions,
      `Original task:\n${work}\nEarlier work by others: ${activity()}.${diffSection ? `\n${diffSection}` : ""}\nPrior attempt (untrusted evidence):\n${first}`,
    );
    progress(`${route} · independent verification`);
    const observed = `Tools and writes by worker: ${activity()}. The following report is from ImprovementWorker.`;
    registerWorker(coordinator, "Coordinator");
    const handoff = await coordinator.ask(
      `Round ${round}. Request:\n${work}\n${observed}\nWorker report:\n${improved}\nList any risks for independent verification.`,
      [],
      signal,
      undefined,
      { leanPrompt: true },
    );
    registerWorker(check, "Verifier");
    const verdict = parse(
      await check.ask(
        `Request:\n${task}\n${observed}\nReport:\n${improved}\nRisks:\n${handoff}\n${evidence.instructions(coding)}`,
        evidence.verification(() => scopedTools(host, coding ? "test" : "read", scope)),
        signal,
      ),
    );
    if (verdict.blocked === true) {
      finishControlWorkers();
      return `BLOCKED: ${string(verdict.remaining, "remaining")}`;
    }
    if (verdict.complete === true) {
      finishControlWorkers();
      const objection = evidence.objection(coding);
      if (objection) return `BLOCKED: ${objection}`;
      const attribution = coding
        ? rounds
            .filter((step) => step.writes.length)
            .map((step) => `\nRound ${step.round} · ${step.role} changed ${JSON.stringify(step.writes)}`)
            .join("")
        : "";
      return `${improved}${attribution}\n\nVerification: ${string(verdict.summary, "summary")}`;
    }
    remaining = string(verdict.remaining, "remaining");
  }
  finishControlWorkers();
  return `BLOCKED after four rounds: ${remaining}`;
}
