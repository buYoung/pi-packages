import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { builtin, type Mask } from "../runtime/masking.ts";
import { clipLine } from "../runtime/model.ts";
import type {
  PersistedRunSummary,
  RunMode,
  RunObserver,
  RunSnapshot,
  RunStatus,
  WorkerLifecycleEvent,
  WorkerRegistration,
  WorkerSnapshot,
  WorkerState,
  WorkerUsage,
} from "../runtime/run-observer.ts";
import { stateRoot } from "../runtime/values.ts";

export interface StartRunParams {
  id: string;
  toolCallId: string;
  mode: RunMode;
  route: string;
  task: string;
  dir: string;
  cwd: string;
  mask?: Mask;
}

export interface RunHandle {
  readonly id: string;
  readonly observer: RunObserver;
  finish(
    status: Exclude<RunStatus, "running">,
    options?: { summary?: string; error?: string },
  ): PersistedRunSummary | undefined;
}

interface MutableWorker {
  id: string;
  role: string;
  label: string;
  parentId?: string;
  predecessorId?: string;
  model: string;
  thinkingLevel?: ModelThinkingLevel;
  state: WorkerState;
  currentTool?: string;
  activity?: string;
  turns: number;
  toolCalls: number;
  usage: WorkerUsage;
  cwd: string;
  sessionDir: string;
  sessionFile?: string;
  forked?: boolean;
  error?: string;
  startedAt: number;
  updatedAt: number;
  turnStartedAt?: number;
  taskSummary?: string;
  liveKind?: WorkerSnapshot["liveKind"];
  liveText?: string;
  liveTool?: string;
}

interface MutableRun {
  id: string;
  toolCallId: string;
  mode: RunMode;
  route: string;
  task: string;
  dir: string;
  cwd: string;
  status: RunStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  summary?: string;
  error?: string;
  mask: Mask;
  workerOrder: string[];
  workers: Map<string, MutableWorker>;
}

const VALID_MODES = new Set<RunMode>(["boost", "teamwork"]);
const VALID_TERMINAL_STATUSES = new Set<Exclude<RunStatus, "running">>(["completed", "failed", "aborted"]);
const VALID_WORKER_STATES = new Set<WorkerState>(["working", "waiting", "done", "failed", "killed"]);
const VALID_THINKING_LEVELS = new Set<ModelThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);
const MAX_LINE_CHARS = 240;
const MAX_LIVE_TEXT_CHARS = 4096;

function maskClip(value: string, mask: Mask, max = MAX_LINE_CHARS): string {
  return clipLine(mask.text(value), max) ?? "";
}

function maskTail(value: string, mask: Mask, max = MAX_LIVE_TEXT_CHARS): string {
  const masked = mask.text(value);
  return masked.length <= max ? masked : masked.slice(masked.length - max);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatLiveTool(tool?: string, snippet?: string, bytes?: number, lines?: number): string | undefined {
  const head = [tool, snippet].filter(Boolean).join(" ");
  const metrics = [
    bytes !== undefined && bytes > 0 ? formatBytes(bytes) : "",
    lines !== undefined && lines > 0 ? `${lines}L` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const combined = [head, metrics].filter(Boolean).join(" · ");
  return combined || undefined;
}

function clearLiveStream(worker: MutableWorker, clearTurnStart = false): void {
  worker.liveKind = undefined;
  worker.liveText = undefined;
  worker.liveTool = undefined;
  if (clearTurnStart) worker.turnStartedAt = undefined;
}

function emptyUsage(): WorkerUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

function isWithin(root: string, candidate: string, allowEqual: boolean): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function isRealPathWithin(root: string, candidate: string, allowEqual: boolean): boolean {
  if (!isWithin(root, candidate, allowEqual)) return false;
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rootStat = lstatSync(resolvedRoot, { throwIfNoEntry: false });
  if (!rootStat) return true;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const rel = relative(resolvedRoot, resolvedCandidate);
  let current = resolvedRoot;
  let candidateExists = true;
  if (rel !== "") {
    for (const part of rel.split(sep)) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) {
        candidateExists = false;
        break;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
  }
  if (!candidateExists) return true;
  try {
    return isWithin(realpathSync(resolvedRoot), realpathSync(resolvedCandidate), allowEqual);
  } catch {
    return false;
  }
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalText(value: unknown, mask: Mask, max = MAX_LINE_CHARS): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const clipped = maskClip(value, mask, max);
  return clipped || undefined;
}

function cloneWorker(worker: MutableWorker, persisted = false): WorkerSnapshot {
  const usage: WorkerUsage = {
    input: worker.usage.input,
    output: worker.usage.output,
    cacheRead: worker.usage.cacheRead,
    cacheWrite: worker.usage.cacheWrite,
    totalTokens: worker.usage.totalTokens,
    ...(worker.usage.cost !== undefined && worker.usage.cost > 0 ? { cost: worker.usage.cost } : {}),
  };
  return {
    id: worker.id,
    role: worker.role,
    label: worker.label,
    ...(worker.parentId ? { parentId: worker.parentId } : {}),
    ...(worker.predecessorId ? { predecessorId: worker.predecessorId } : {}),
    model: worker.model,
    ...(worker.thinkingLevel ? { thinkingLevel: worker.thinkingLevel } : {}),
    state: worker.state,
    ...(worker.currentTool ? { currentTool: worker.currentTool } : {}),
    ...(worker.activity ? { activity: worker.activity } : {}),
    turns: worker.turns,
    toolCalls: worker.toolCalls,
    usage,
    cwd: worker.cwd,
    sessionDir: worker.sessionDir,
    ...(worker.sessionFile ? { sessionFile: worker.sessionFile } : {}),
    ...(worker.forked ? { forked: true } : {}),
    ...(worker.error ? { error: worker.error } : {}),
    startedAt: worker.startedAt,
    updatedAt: worker.updatedAt,
    ...(worker.taskSummary ? { taskSummary: worker.taskSummary } : {}),
    ...(!persisted && worker.turnStartedAt !== undefined ? { turnStartedAt: worker.turnStartedAt } : {}),
    ...(!persisted && worker.liveKind ? { liveKind: worker.liveKind } : {}),
    ...(!persisted && worker.liveText !== undefined ? { liveText: worker.liveText } : {}),
    ...(!persisted && worker.liveTool ? { liveTool: worker.liveTool } : {}),
  };
}

function snapshotOf(run: MutableRun, persisted = false): RunSnapshot {
  const workers: WorkerSnapshot[] = [];
  for (const id of run.workerOrder) {
    const worker = run.workers.get(id);
    if (worker) workers.push(cloneWorker(worker, persisted));
  }
  return {
    id: run.id,
    toolCallId: run.toolCallId,
    mode: run.mode,
    route: run.route,
    task: run.task,
    dir: run.dir,
    cwd: run.cwd,
    status: run.status,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.error ? { error: run.error } : {}),
    workers,
  };
}

function parseWorker(raw: unknown, runDir: string, mask: Mask): MutableWorker | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.id !== "string" ||
    !item.id.trim() ||
    typeof item.role !== "string" ||
    !item.role.trim() ||
    typeof item.model !== "string" ||
    !item.model.trim() ||
    typeof item.cwd !== "string" ||
    !item.cwd.trim() ||
    !isAbsolute(item.cwd) ||
    typeof item.sessionDir !== "string" ||
    !item.sessionDir.trim() ||
    !isAbsolute(item.sessionDir) ||
    typeof item.state !== "string" ||
    !VALID_WORKER_STATES.has(item.state as WorkerState)
  ) {
    return undefined;
  }
  const sessionDir = resolve(item.sessionDir);
  if (!isRealPathWithin(runDir, sessionDir, true)) return undefined;
  let sessionFile: string | undefined;
  if (typeof item.sessionFile === "string" && item.sessionFile.trim()) {
    if (!isAbsolute(item.sessionFile)) return undefined;
    const resolvedFile = resolve(item.sessionFile);
    if (dirname(resolvedFile) !== sessionDir || !resolvedFile.endsWith(".jsonl")) return undefined;
    const fileStat = lstatSync(resolvedFile, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1)) return undefined;
    sessionFile = resolvedFile;
  }
  const usageRaw =
    item.usage && typeof item.usage === "object" && !Array.isArray(item.usage)
      ? (item.usage as Record<string, unknown>)
      : {};
  const input = nonNegativeNumber(usageRaw.input);
  const output = nonNegativeNumber(usageRaw.output);
  const cacheRead = nonNegativeNumber(usageRaw.cacheRead);
  const cacheWrite = nonNegativeNumber(usageRaw.cacheWrite);
  const totalTokens = nonNegativeNumber(usageRaw.totalTokens) || input + output + cacheRead + cacheWrite;
  const cost = nonNegativeNumber(usageRaw.cost);
  const role = maskClip(item.role, mask, 80);
  const label = optionalText(item.label, mask, 80) ?? role;
  const thinkingLevel =
    typeof item.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(item.thinkingLevel as ModelThinkingLevel)
      ? (item.thinkingLevel as ModelThinkingLevel)
      : undefined;
  const startedAt = nonNegativeNumber(item.startedAt);
  const updatedAt = nonNegativeNumber(item.updatedAt) || startedAt;
  return {
    id: item.id,
    role,
    label,
    parentId: typeof item.parentId === "string" && item.parentId.trim() ? item.parentId : undefined,
    predecessorId: typeof item.predecessorId === "string" && item.predecessorId.trim() ? item.predecessorId : undefined,
    model: maskClip(item.model, mask, 120),
    thinkingLevel,
    state: item.state as WorkerState,
    currentTool: optionalText(item.currentTool, mask, 80),
    activity: optionalText(item.activity, mask, 140),
    turns: Math.floor(nonNegativeNumber(item.turns)),
    toolCalls: Math.floor(nonNegativeNumber(item.toolCalls)),
    usage: { input, output, cacheRead, cacheWrite, totalTokens, ...(cost > 0 ? { cost } : {}) },
    cwd: resolve(item.cwd),
    sessionDir,
    sessionFile,
    forked: item.forked === true ? true : undefined,
    error: optionalText(item.error, mask, MAX_LINE_CHARS),
    startedAt,
    updatedAt,
    taskSummary: optionalText(item.taskSummary, mask, MAX_LINE_CHARS),
  };
}

export class LiveRunRegistry {
  private readonly runs = new Map<string, MutableRun>();
  private readonly byToolCall = new Map<string, string>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<() => void>();

  startRun(params: StartRunParams): RunHandle {
    const mask = params.mask ?? builtin;
    const now = Date.now();
    const run: MutableRun = {
      id: params.id,
      toolCallId: params.toolCallId,
      mode: params.mode,
      route: maskClip(params.route, mask, 80),
      task: maskClip(params.task, mask, MAX_LINE_CHARS),
      dir: resolve(params.dir),
      cwd: resolve(params.cwd),
      status: "running",
      startedAt: now,
      updatedAt: now,
      mask,
      workerOrder: [],
      workers: new Map(),
    };
    this.storeRun(run);
    this.notify();

    const observer: RunObserver = {
      onRoute: (route) => {
        if (this.runs.get(run.id) !== run || run.status !== "running") return;
        const clean = maskClip(route, run.mask, 80);
        if (!clean || clean === run.route) return;
        run.route = clean;
        run.updatedAt = Date.now();
        this.notify();
      },
      onWorkerCreated: (registration) => {
        if (this.runs.get(run.id) !== run) return;
        this.registerWorker(run, registration);
        this.notify();
      },
      onWorkerEvent: (workerId, event) => {
        if (this.runs.get(run.id) !== run) return;
        if (this.applyWorkerEvent(run, workerId, event)) this.notify();
      },
      onWorkerState: (workerId, state, error) => {
        if (this.runs.get(run.id) !== run) return;
        const worker = run.workers.get(workerId);
        if (!worker) return;
        const nowTs = Date.now();
        worker.state = state;
        if (state !== "working") {
          worker.currentTool = undefined;
          worker.activity = undefined;
          clearLiveStream(worker, true);
        }
        if (error !== undefined) {
          worker.error = error.trim() ? maskClip(error, run.mask) : undefined;
        }
        worker.updatedAt = nowTs;
        run.updatedAt = nowTs;
        this.notify();
      },
    };

    return {
      id: run.id,
      observer,
      finish: (status, options) => {
        if (this.runs.get(run.id) !== run) return undefined;
        const nowTs = Date.now();
        run.status = status;
        run.finishedAt = nowTs;
        run.updatedAt = nowTs;
        if (options?.summary !== undefined) {
          run.summary = options.summary.trim() ? maskClip(options.summary, run.mask) : undefined;
        }
        if (options?.error !== undefined) {
          run.error = options.error.trim() ? maskClip(options.error, run.mask) : undefined;
        }
        for (const worker of run.workers.values()) {
          if (worker.state === "working") {
            worker.state = status === "aborted" ? "killed" : status === "failed" ? "failed" : "done";
            worker.currentTool = undefined;
            worker.activity = undefined;
            clearLiveStream(worker, true);
            worker.updatedAt = nowTs;
          } else if (worker.state === "waiting" && status === "completed" && worker.turns > 0) {
            worker.state = "done";
            clearLiveStream(worker, true);
            worker.updatedAt = nowTs;
          } else {
            clearLiveStream(worker, true);
          }
        }
        this.notify();
        return this.serialize(run.id);
      },
    };
  }

  get(runId: string): RunSnapshot | undefined {
    const run = this.runs.get(runId);
    return run ? snapshotOf(run) : undefined;
  }

  getByToolCall(toolCallId: string): RunSnapshot | undefined {
    const runId = this.byToolCall.get(toolCallId);
    return runId ? this.get(runId) : undefined;
  }

  structureKey(runId: string): string {
    const run = this.runs.get(runId);
    if (!run) return "";
    let key = `${run.status}:${run.route}:`;
    for (const id of run.workerOrder) {
      const worker = run.workers.get(id);
      if (worker) key += `${worker.id}=${worker.state},`;
    }
    return key;
  }

  activeRun(): RunSnapshot | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const run = this.runs.get(this.order[i]);
      if (run?.status === "running") return snapshotOf(run);
    }
    return undefined;
  }

  latestRun(): RunSnapshot | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const run = this.runs.get(this.order[i]);
      if (run) return snapshotOf(run);
    }
    return undefined;
  }

  list(): readonly RunSnapshot[] {
    const result: RunSnapshot[] = [];
    for (const id of this.order) {
      const run = this.runs.get(id);
      if (run) result.push(snapshotOf(run));
    }
    return result;
  }

  serialize(runId: string): PersistedRunSummary | undefined {
    const run = this.runs.get(runId);
    if (!run || run.status === "running") return undefined;
    // Strip transient live streaming buffers so session persistence stays bounded and clean.
    const snap = snapshotOf(run, true);
    return {
      version: 1,
      id: snap.id,
      toolCallId: snap.toolCallId,
      mode: snap.mode,
      route: snap.route,
      task: snap.task,
      dir: snap.dir,
      cwd: snap.cwd,
      status: run.status,
      startedAt: snap.startedAt,
      finishedAt: snap.finishedAt ?? snap.updatedAt,
      ...(snap.summary ? { summary: snap.summary } : {}),
      ...(snap.error ? { error: snap.error } : {}),
      workers: snap.workers,
    };
  }

  hydrateSummary(
    raw: unknown,
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "isProjectTrusted">>,
    mask: Mask = builtin,
    options?: { silent?: boolean },
  ): RunSnapshot | undefined {
    if (ctx.isProjectTrusted?.() === false) return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (
      item.version !== 1 ||
      typeof item.id !== "string" ||
      !item.id.trim() ||
      typeof item.toolCallId !== "string" ||
      !item.toolCallId.trim() ||
      typeof item.mode !== "string" ||
      !VALID_MODES.has(item.mode as RunMode) ||
      typeof item.route !== "string" ||
      !item.route.trim() ||
      typeof item.task !== "string" ||
      typeof item.dir !== "string" ||
      !item.dir.trim() ||
      !isAbsolute(item.dir) ||
      typeof item.cwd !== "string" ||
      !item.cwd.trim() ||
      !isAbsolute(item.cwd) ||
      typeof item.status !== "string" ||
      !VALID_TERMINAL_STATUSES.has(item.status as Exclude<RunStatus, "running">) ||
      !Array.isArray(item.workers)
    ) {
      return undefined;
    }

    const root = stateRoot(ctx);
    const dir = resolve(item.dir);
    if (!isRealPathWithin(join(root, item.mode), dir, false)) return undefined;
    if (resolve(item.cwd) !== resolve(ctx.cwd)) return undefined;

    const existing = this.runs.get(item.id);
    if (existing) return existing.toolCallId === item.toolCallId ? snapshotOf(existing) : undefined;

    const workers = new Map<string, MutableWorker>();
    const workerOrder: string[] = [];
    for (const entry of item.workers) {
      const parsed = parseWorker(entry, dir, mask);
      if (!parsed || workers.has(parsed.id)) continue;
      workers.set(parsed.id, parsed);
      workerOrder.push(parsed.id);
    }
    const startedAt = nonNegativeNumber(item.startedAt);
    const finishedAt = nonNegativeNumber(item.finishedAt) || startedAt;
    const run: MutableRun = {
      id: item.id,
      toolCallId: item.toolCallId,
      mode: item.mode as RunMode,
      route: maskClip(item.route, mask, 80),
      task: maskClip(item.task, mask, MAX_LINE_CHARS),
      dir,
      cwd: resolve(item.cwd),
      status: item.status as Exclude<RunStatus, "running">,
      startedAt,
      updatedAt: finishedAt,
      finishedAt,
      summary: optionalText(item.summary, mask),
      error: optionalText(item.error, mask),
      mask,
      workerOrder,
      workers,
    };
    this.storeRun(run);
    if (!options?.silent) this.notify();
    return snapshotOf(run);
  }

  hydrateBranch(
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "isProjectTrusted">>,
    mask: Mask = builtin,
  ): void {
    if (ctx.isProjectTrusted?.() === false) return;
    const branch = ctx.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return;
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === "hive-run") {
        this.hydrateSummary(entry.data, ctx, mask);
      }
    }
  }

  watch(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.runs.clear();
    this.byToolCall.clear();
    this.order.length = 0;
    this.notify();
  }

  private storeRun(run: MutableRun): void {
    const previous = this.runs.get(run.id);
    if (previous) {
      this.byToolCall.delete(previous.toolCallId);
      const index = this.order.indexOf(run.id);
      if (index !== -1) this.order.splice(index, 1);
    }
    this.runs.set(run.id, run);
    this.byToolCall.set(run.toolCallId, run.id);
    this.order.push(run.id);
  }

  private registerWorker(run: MutableRun, reg: WorkerRegistration): void {
    const now = Date.now();
    const role = maskClip(reg.role, run.mask, 80);
    const label = reg.label?.trim() ? maskClip(reg.label, run.mask, 80) : role;
    const existing = run.workers.get(reg.id);
    if (existing) {
      existing.role = role;
      existing.label = label;
      existing.model = maskClip(reg.model, run.mask, 120);
      existing.thinkingLevel = reg.thinkingLevel;
      existing.cwd = resolve(reg.cwd);
      existing.sessionDir = resolve(reg.sessionDir);
      existing.sessionFile = reg.sessionFile ? resolve(reg.sessionFile) : existing.sessionFile;
      existing.parentId = reg.parentId ?? existing.parentId;
      existing.predecessorId = reg.predecessorId ?? existing.predecessorId;
      existing.forked = reg.forked ?? existing.forked;
      existing.updatedAt = now;
      run.updatedAt = now;
      return;
    }
    const worker: MutableWorker = {
      id: reg.id,
      role,
      label,
      parentId: reg.parentId,
      predecessorId: reg.predecessorId,
      model: maskClip(reg.model, run.mask, 120),
      thinkingLevel: reg.thinkingLevel,
      state: "waiting",
      turns: 0,
      toolCalls: 0,
      usage: emptyUsage(),
      cwd: resolve(reg.cwd),
      sessionDir: resolve(reg.sessionDir),
      sessionFile: reg.sessionFile ? resolve(reg.sessionFile) : undefined,
      forked: reg.forked ? true : undefined,
      startedAt: now,
      updatedAt: now,
    };
    run.workers.set(reg.id, worker);
    run.workerOrder.push(reg.id);
    run.updatedAt = now;
  }

  private applyWorkerEvent(run: MutableRun, workerId: string, event: WorkerLifecycleEvent): boolean {
    const worker = run.workers.get(workerId);
    if (!worker) return false;
    const now = Date.now();
    switch (event.type) {
      case "started":
        worker.state = "working";
        worker.currentTool = undefined;
        worker.activity = "thinking";
        worker.error = undefined;
        worker.turnStartedAt = now;
        clearLiveStream(worker);
        if (event.taskSummary) {
          const summary = maskClip(event.taskSummary, run.mask, MAX_LINE_CHARS);
          if (summary) worker.taskSummary = summary;
        }
        break;
      case "turn_start":
        worker.state = "working";
        worker.turns += 1;
        worker.currentTool = undefined;
        worker.activity = "thinking";
        worker.turnStartedAt = now;
        clearLiveStream(worker);
        break;
      case "heartbeat":
        worker.activity = maskClip(event.message, run.mask, 140);
        break;
      case "stream": {
        worker.state = "working";
        worker.liveKind = event.kind;
        if (event.kind === "toolcall") {
          const tool = event.tool ? maskClip(event.tool, run.mask, 80) : undefined;
          const snippet = event.text ? maskClip(event.text, run.mask, 100) : undefined;
          const formatted = formatLiveTool(tool, snippet, event.bytes, event.lines);
          worker.liveTool = formatted;
          worker.liveText = undefined;
          if (formatted) worker.activity = formatted;
        } else if (event.kind === "tool_output") {
          worker.liveTool = event.tool ? maskClip(event.tool, run.mask, 80) : worker.currentTool;
          if (event.text !== undefined) worker.liveText = maskTail(event.text, run.mask, MAX_LIVE_TEXT_CHARS);
        } else if (event.kind === "text") {
          worker.liveTool = undefined;
          if (event.text !== undefined) worker.liveText = maskTail(event.text, run.mask, MAX_LIVE_TEXT_CHARS);
          const preview = event.text ? maskClip(event.text, run.mask, 100) : "";
          worker.activity = preview ? `writing: ${preview}` : "writing";
        } else {
          worker.liveTool = undefined;
          if (event.text !== undefined) worker.liveText = maskTail(event.text, run.mask, MAX_LIVE_TEXT_CHARS);
          worker.activity = "thinking";
        }
        break;
      }
      case "usage": {
        const u = event.usage;
        const input = nonNegativeNumber(u.input);
        const output = nonNegativeNumber(u.output);
        const cacheRead = nonNegativeNumber(u.cacheRead);
        const cacheWrite = nonNegativeNumber(u.cacheWrite);
        const total = nonNegativeNumber(u.totalTokens) || input + output + cacheRead + cacheWrite;
        const cost = nonNegativeNumber(u.cost?.total);
        worker.usage.input += input;
        worker.usage.output += output;
        worker.usage.cacheRead += cacheRead;
        worker.usage.cacheWrite += cacheWrite;
        worker.usage.totalTokens += total;
        if (cost > 0) worker.usage.cost = (worker.usage.cost ?? 0) + cost;
        break;
      }
      case "tool_start": {
        worker.state = "working";
        worker.toolCalls += 1;
        const tool = maskClip(event.tool, run.mask, 80);
        const args = event.argsSummary ? maskClip(event.argsSummary, run.mask, 100) : "";
        worker.currentTool = tool;
        worker.activity = args ? `${tool} ${args}` : tool;
        clearLiveStream(worker);
        break;
      }
      case "tool_end": {
        const tool = maskClip(event.tool, run.mask, 80);
        if (worker.currentTool === tool) worker.currentTool = undefined;
        clearLiveStream(worker);
        worker.activity = event.isError ? `${tool} failed` : "thinking";
        break;
      }
      case "finished":
        worker.state = event.state ?? "done";
        worker.currentTool = undefined;
        worker.activity = undefined;
        clearLiveStream(worker, true);
        break;
      case "failed":
        worker.state = event.aborted ? "killed" : "failed";
        worker.currentTool = undefined;
        worker.activity = undefined;
        clearLiveStream(worker, true);
        worker.error = event.error ? maskClip(event.error, run.mask) : undefined;
        break;
    }
    worker.updatedAt = now;
    run.updatedAt = now;
    return true;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
