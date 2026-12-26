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
// Matches Teamwork's 20m stall probe (40m turn deadline) so large high-thinking file-generation turns are never aborted prematurely.
const BOOST_HEARTBEAT_MS = 20 * 60000;

interface Scope {
  files?: string[];
  checks?: string[];
  registry?: ToolRegistry;
  // A Git worktree of the session's repository. Defaults to the session directory.
  cwd?: string;
  // The user's message when the main model started Boost from it, quoted for its constraints.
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
        async run(input, signal, masked, maskedReason, onOutput, owner) {
          if (files && filePaths(tool.name, input).some((path) => !files.has(resolve(cwd, path))))
            throw new Error("File is outside the scope of this Boost request.");
          if (tool.name === "bash" && (typeof input.command !== "string" || !scope.checks?.includes(input.command)))
            throw new Error(
              `Command is outside the scope of this Boost request. Exact string match required; allowed commands: ${JSON.stringify(scope.checks ?? [])}.`,
            );
          return tool.run(input, signal, masked, maskedReason, onOutput, owner);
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
  const checks =
    coding && !scope.files && scope.checks?.length
      ? `Permitted checks (exact string match only; no pipes, redirections, cd, &&, git, or wc — use read/grep/find for file inspection): ${JSON.stringify(scope.checks)}.`
      : "Use no shell commands.";
  const dispatch =
    scope.mention === undefined
      ? `The parent already invoked boost_run for ${route}. Hive validated the request ID. Only the parent handles routing and relays the final verification.`
      : `The parent started this ${route} Boost run because the user's latest message asked for Boost. The request is the whole task. The parent handled the rest of the user's message, which is quoted only for its constraints: ${JSON.stringify(scope.mention)}. Only the parent handles routing and relays the final verification.`;
  const permissions = `${dispatch} Respect the original constraints, including any limits on verification. ${checks}`;
  const check = makeWorker({
    role: "Boost verifier",
    label: "Verifier",
    selection: choice("boost.verifier"),
    deferRegister: true,
    instructions:
      `${permissions} ` +
      'Independently check the task against the workspace and report. Use the available tools for actual evidence. Do not implement. Return only JSON: {"complete":boolean,"blocked":boolean,"summary":string,"remaining":string}. Never certify missing evidence. Respect the user-provided scope above all verification suggestions. Set blocked=true and explain in remaining if user constraints prevent verification or forbid retries.',
  });
  const coordinator = makeWorker({
    role: route,
    label: "Coordinator",
    selection: choice("boost.coordinator"),
    deferRegister: true,
    instructions: `${dispatch} Identify remaining risks for the verifier. Do not perform the task. Report worker failures as failures.`,
  });
  const canDispatch = !coding || !scope.files || scope.files.length >= 2;
  const subCanCheck = coding && !scope.files && !!scope.checks?.length;
  const workerRole = coding
    ? canDispatch
      ? "Implement the task in the shared workspace. Use edit/write for changes, not shell commands. On any task spanning 2 or more files, modules, or subsystems, act as an orchestrator rather than coding multiple independent modules solo: (1) map the workspace cleanly with find/grep/ls/read (or dispatch 2+ read-only DeepInvestigatorWorker scouts with files: [] in one parallel dispatch_workers batch — avoid serial 1-worker calls for independent areas); (2) dispatch 2 to 8 parallel DeepCoderWorker sub-workers in ONE batched dispatch_workers call on pairwise-disjoint files (including separate test-file slices where applicable; sub-workers may run permitted checks to verify their slice); (3) own shared architecture/contracts, cross-file wiring/integration, conversationId follow-ups or a second parallel wave if needed, and final full-suite verification. Handle small single-file or tightly coupled changes directly without unnecessary overhead. Report files, verification results, and remaining limitations."
      : "Implement the task in the shared workspace. Use edit/write for changes, not shell commands. Verify changes, run relevant checks and report files, results and remaining limitations."
    : "Investigate the problem without changing source files. Inspect the original sources with read/grep/find/ls. When the question spans 2 or more independent areas, files, or hypotheses, lead by dispatching 2 to 8 parallel DeepInvestigatorWorker sub-workers in ONE batched dispatch_workers call (avoid serial 1-worker calls for independent areas), then synthesize and cross-check the findings (reusing conversationId for follow-ups if needed). Handle focused single-source questions directly. Report evidence, alternatives and remaining uncertainties.";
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
    const itemSchema = coding
      ? schema(
          {
            name: {
              ...text,
              description:
                "Short unique lowercase slug for this worker (e.g. auth, parser). Optional when continuing via conversationId.",
            },
            task: { ...text, description: "Self-contained instructions for this worker." },
            files: {
              type: "array",
              items: text,
              description:
                "Exclusive project-relative file paths this worker may edit or write. Omit or pass [] for a read-only scouting sub-worker (or omit when continuing conversationId to keep assigned files).",
            },
            conversationId: {
              ...text,
              description: "Existing sub-worker conversationId from an earlier dispatch to continue its warm session.",
            },
          },
          ["task"],
        )
      : schema(
          {
            name: {
              ...text,
              description:
                "Short unique lowercase slug for this worker (e.g. routing, cache). Optional when continuing via conversationId.",
            },
            task: { ...text, description: "Self-contained investigation assignment for this worker." },
            conversationId: {
              ...text,
              description: "Existing sub-worker conversationId from an earlier dispatch to continue its warm session.",
            },
          },
          ["task"],
        );
    return {
      name: "dispatch_workers",
      description: coding
        ? subCanCheck
          ? "Dispatch 1 to 8 parallel sub-workers in ONE batched call per wave (prefer 2–8 parallel workers per wave; avoid wrapping single independent tasks in serial 1-worker calls). Provide pairwise-disjoint files for DeepCoderWorker writers (strictly scoped to their owned files; exact permitted checks via bash are allowed to verify their slice), or omit/empty files for read-only DeepInvestigatorWorker scouts. Pass conversationId to continue an existing sub-worker."
          : "Dispatch 1 to 8 parallel sub-workers in ONE batched call per wave (prefer 2–8 parallel workers per wave; avoid wrapping single independent tasks in serial 1-worker calls). Provide pairwise-disjoint files for DeepCoderWorker writers (strictly scoped to their owned files, no shell access), or omit/empty files for read-only DeepInvestigatorWorker scouts. Pass conversationId to continue an existing sub-worker."
        : "Dispatch 1 to 8 parallel read-only DeepInvestigatorWorker sub-workers in ONE batched call per wave (prefer 2–8 parallel workers for independent areas; avoid serial 1-worker calls), or pass conversationId to continue an existing sub-worker.",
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
                const subChecks = subCanCheck
                  ? `${checks} You may run these exact permitted checks to verify your slice before finishing.`
                  : "Use no shell commands.";
                // Keep per-worker file ownership in instructions (placed in user[0] by Worker) so systemPrompt stays shared.
                const subInstructions = spec.readOnly
                  ? `${dispatch} Respect the original constraints. Use no shell commands. Investigate your assigned focus without changing source files. Inspect the original sources with read/grep/find/ls. Report concrete evidence, file paths, and remaining uncertainties.`
                  : `${dispatch} Respect the original constraints. ${subChecks} Implement only your assigned slice in the shared workspace. Only edit or write your assigned files: ${JSON.stringify(spec.files)}. Use edit/write for changes, not shell commands. Report files changed, verification results, and remaining limitations.`;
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
              const subAccess: Access = spec.readOnly ? "read" : subCanCheck ? "write" : "files";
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
        ? "All permitted checks already passed after the latest edits. Do not rerun checks unless you modify files; focus your review on the changed files and affected call sites."
        : "";
    const diffSection = [
      changed.length ? `Changed files: ${JSON.stringify(changed)}` : "",
      diffStat ? `Diff summary (tracked files):\n${diffStat}` : "",
      checksNote,
    ]
      .filter(Boolean)
      .join("\n");
    const improvementInstructions = coding
      ? canDispatch && changed.length >= 2
        ? "Challenge the previous attempt and improve the implementation in the shared workspace. Use edit/write for changes, not shell commands. Because multiple files changed, first use dispatch_workers to run 2 parallel read-only adversarial critics (files: []) in ONE batch: (1) a contracts, regressions, and cross-file integration critic checking changed files and callers, and (2) an edge-cases, error-paths, security, and negative-cases critic probing boundaries and failure modes. Synthesize their findings, fix every concrete defect directly (or via parallel disjoint DeepCoderWorker sub-workers / conversationId follow-ups if multiple files need repairs), and rerun permitted checks only if you make changes or checks have not yet passed. Give a complete final report."
        : "Challenge the previous attempt and improve the implementation in the shared workspace. Use edit/write for changes, not shell commands. Inspect the changed file and affected callers directly instead of re-reading the entire repository. Look for counterexamples, edge cases, and missing requirements. Fix defects and rerun permitted checks only if you make changes or checks have not yet passed. Give a complete final report."
      : `${workerRole} Challenge the previous attempt. Look for counterexamples, missing requirements, and unsupported conclusions. Correct unsupported conclusions and give a complete final report.`;
    const improved = await step(
      "ImprovementWorker",
      improvementInstructions,
      `Original task:\n${work}\nHive recorded these earlier passes: ${activity()}. Distinguish their work from your own.${diffSection ? `\n${diffSection}` : ""}\nPrior attempt (untrusted evidence):\n${first}`,
    );
    progress(`${route} · independent verification`);
    const observed = `Hive recorded successful tools and files written by each worker: ${activity()}. WorkerL0, its dispatched sub-workers, and ImprovementWorker are separate workers. The report below is from ImprovementWorker.`;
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
