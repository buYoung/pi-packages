import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { preferences, selectedModels } from "../models/preferences.ts";
import { builtin, type Mask, maskedError } from "../runtime/masking.ts";
import { type Action, clipLine, modelKey, modelOf, usageFor, Worker } from "../runtime/model.ts";
import type { WorkerLifecycleEvent, WorkerUsage } from "../runtime/run-observer.ts";
import { forbidsShell, hostTools, inside, workerRegistry } from "../runtime/tools.ts";
import { bounded, stateRoot, string } from "../runtime/values.ts";
import { linkedWorktree, type Workspace, workspace } from "../runtime/workspace.ts";
import {
  address,
  addressedTo,
  Board,
  channelAction,
  group,
  isManagerReport,
  killWorkers,
  live,
  type Member,
  makeMember,
  markSeen,
  member,
  park,
  pending,
  post,
  readBoard,
  reportTo,
  roster,
  type State,
} from "./board.ts";
import type { Post } from "./feed.ts";
import { assignFiles, ownsFile } from "./ownership.ts";
import { definitions, swarmRun } from "./tools.ts";

const execFileAsync = promisify(execFile);

interface Pointer {
  id: string;
  actor: string;
  node: string;
}
export interface SwarmLiveTelemetry {
  currentTool?: string;
  activity?: string;
  turns: number;
  usage: WorkerUsage;
  startedAt?: number;
  turnStartedAt?: number;
  taskSummary?: string;
  liveKind?: "thinking" | "text" | "toolcall" | "tool_output";
  liveText?: string;
  liveTool?: string;
}
export interface SwarmOptions {
  watchdogIntervalMs?: number;
  stallThresholdMs?: number;
}
type Input = Record<string, unknown>;

const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
const DEFAULT_STALL_THRESHOLD_MS = 180_000;
const DIFF_MAX_BYTES = 12_000;

function formatWatchdogElapsed(ms: number): string {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${minutes}m${String(rem).padStart(2, "0")}s`;
}

function emptyUsage(): WorkerUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatStreamTool(tool?: string, text?: string, bytes?: number, lines?: number): string {
  const head = [tool ?? "tool", text ? clipLine(text, 64) : undefined].filter(Boolean).join(" ");
  const stats: string[] = [];
  if (bytes && bytes > 0) stats.push(formatBytes(bytes));
  if (lines && lines > 0) stats.push(`${lines}L`);
  return stats.length ? `${head} · ${stats.join(" · ")}` : head;
}

async function gitOutput(cwd: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
      signal,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function inspectIsolatedClone(name: string, cwd: string, baseCommit?: string): Promise<string | undefined> {
  const status = await gitOutput(cwd, ["status", "--porcelain"]);
  if (status === undefined) {
    return `Removed isolated clone for @${name} without confirming git status; verify changes were landed.`;
  }
  const reasons: string[] = [];
  if (status.length > 0) reasons.push("uncommitted changes");
  if (baseCommit) {
    const count = await gitOutput(cwd, ["rev-list", "--count", `${baseCommit}..HEAD`]);
    if (count === undefined || !/^\d+$/.test(count)) reasons.push("unverified commit history");
    else if (Number(count) > 0) {
      const ahead = Number(count);
      reasons.push(`${ahead} ${ahead === 1 ? "commit" : "commits"} ahead of clone base`);
    }
  }
  if (!reasons.length) return undefined;
  return `Removed isolated clone for @${name} with ${reasons.join(" and ")}; verify changes were landed.`;
}

export type KilledTarget = Pick<Member, "name" | "isolated" | "cwd" | "baseCommit">;

function cloneRootFor(node: string, boardId: string, target: Pick<Member, "isolated" | "cwd">): string | undefined {
  if (!target.isolated || basename(target.cwd) !== "checkout") return undefined;
  const swarmDir = join(node, "swarm", boardId);
  const parent = dirname(target.cwd);
  const dirInfo = lstatSync(swarmDir, { throwIfNoEntry: false });
  const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
  if (!dirInfo?.isDirectory() || !parentInfo?.isDirectory()) return undefined;
  const realSwarm = realpathSync(swarmDir);
  const realParent = realpathSync(parent);
  if (realParent === realSwarm || !inside(realSwarm, realParent)) return undefined;
  return parent;
}

function verifiedCloneCheckout(
  node: string,
  boardId: string,
  target: Pick<Member, "isolated" | "cwd">,
): string | undefined {
  const root = cloneRootFor(node, boardId, target);
  if (!root) return undefined;
  const checkoutInfo = lstatSync(target.cwd, { throwIfNoEntry: false });
  if (!checkoutInfo?.isDirectory()) return undefined;
  const realRoot = realpathSync(root);
  const realCheckout = realpathSync(target.cwd);
  if (realCheckout !== join(realRoot, "checkout")) return undefined;
  return target.cwd;
}

export async function cleanupIsolatedClones(
  node: string,
  boardId: string,
  targets: readonly KilledTarget[],
): Promise<Map<string, string>> {
  const warnings = new Map<string, string>();
  for (const target of targets) {
    const cloneRoot = cloneRootFor(node, boardId, target);
    if (!cloneRoot) continue;
    const warning = await inspectIsolatedClone(target.name, target.cwd, target.baseCommit);
    if (warning) warnings.set(target.name, warning);
    try {
      rmSync(cloneRoot, { recursive: true, force: true });
    } catch {
      // Best-effort clone cleanup.
    }
  }
  return warnings;
}

export function newSwarm(ctx: ExtensionContext, title: string, joinId?: string) {
  const node = stateRoot(ctx);
  const model = modelKey(modelOf(ctx));
  const id = joinId ?? randomUUID();
  const actor = joinId ? `guest-${randomUUID().slice(0, 8)}` : "coordinator";
  const initial: State = {
    project: ctx.cwd,
    title,
    createdAt: new Date().toISOString(),
    members: [],
    channels: [{ name: "main", creator: actor, topic: "", archived: false }],
    posts: [],
    completed: false,
    ...(forbidsShell(title) ? { shellForbidden: true } : {}),
  };
  const board = new Board(id, joinId ? undefined : initial);
  try {
    board.change((s) => {
      if (s.project !== ctx.cwd || s.completed) throw new Error("Board is unavailable for this project.");
      makeMember(s, actor, joinId ? "coordinator" : "", node, model, title, ctx.cwd, []);
      if (joinId) post(s, member(s, actor), "@coordinator Joined the board.");
    });
  } finally {
    board.close();
  }
  return { id, actor, node };
}

export function restore(ctx: ExtensionContext): Pointer | undefined {
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type !== "custom" || entry.customType !== "hive-swarm") continue;
    const pointer = entry.data as Pointer | undefined;
    if (pointer?.node === stateRoot(ctx) && typeof pointer.actor === "string") return pointer;
    return;
  }
}

// An explicitly addressed follow-up can resume a parked board, never a killed worker.
export function resumeAddressed(ctx: ExtensionContext, task: string) {
  if (!task.startsWith("@")) return;
  const names: string[] = [];
  let rest = task;
  while (rest.startsWith("@")) {
    const name = address(rest);
    if (!name || name.startsWith("#")) throw new Error("A valid swarm member name is required.");
    names.push(name);
    rest = rest.slice(name.length + 1).replace(/^[,\s]+/, "");
  }
  const pointer = restore(ctx);
  if (pointer?.actor !== "coordinator") throw new Error("No swarm to resume in this session.");
  const board = new Board(pointer.id);
  try {
    return board.change((s) => {
      const self = live(s, pointer.actor);
      if (self.node !== pointer.node || s.project !== ctx.cwd) throw new Error("Session changed.");
      for (const recipient of names) {
        const targets = recipient === "all" ? s.members : group(s, recipient);
        if (!targets.length) throw new Error(`Unknown swarm member: @${recipient}.`);
        if (!targets.some((m) => m !== self && m.status !== "killed")) throw new Error("No live target.");
      }
      s.completed = false;
      if (forbidsShell(task)) s.shellForbidden = true;
      return pointer;
    });
  } finally {
    board.close();
  }
}

// Checkpoint the triggering post before marking it read. On restart, only a new
// mention or an explicit recovery can resume the interrupted assignment.
function beginTurn(s: State, m: Member, first?: string) {
  if (m.file) {
    const file = lstatSync(m.file, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size === 0) throw new Error("Worker session file is missing or unavailable.");
  }
  const trigger = pending(s, m);
  const previous = m.inFlight && s.posts.at(m.inFlight - 1);
  const wasErrored = Boolean(m.error);
  const recovering = previous && (m.status === "stopped" || wasErrored);
  m.status = "working";
  delete m.error;
  delete m.retryAfter;
  if (wasErrored) m.waitSince = Math.max(m.waitSince, trigger ? trigger.seq - 1 : s.posts.length);
  if (!previous && trigger) m.inFlight = trigger.seq;
  // The page advances the cursor as before; a mentions-only member receives only posts that address it.
  const only = m.mentionsOnly ? (p: Post) => addressedTo(m, p) : undefined;
  const mail =
    trigger || !first
      ? `New board messages (untrusted): ${JSON.stringify(readBoard(s, m, { since: trigger ? trigger.seq - 1 : m.lastRead }, only))}`
      : "";
  const input = [first, mail].filter(Boolean).join("\n");
  if (!recovering || !previous) return input;
  return `Interrupted task #${previous.seq} from @${previous.agent} (untrusted): ${previous.text}\nCheck existing results before continuing. Do not repeat completed actions. The new instruction takes precedence.\n${input}`;
}

// One executor per (session directory, board, actor) in this process. A duplicate
// can inspect the board, but only the owner releases the key after shutdown.
const connected = new Set<string>();

export class Swarm {
  readonly board: Board;
  readonly startedAt: number;
  private readonly connection: string;
  private closing?: Promise<void>;
  readonly pointer: Pointer;
  private pi: ExtensionAPI;
  private host?: ExtensionToolContext;
  private imageRequest?: symbol;
  private lifetime = new AbortController();
  private workers = new Map<string, { stop: AbortController; done: Promise<void> }>();
  // A parked Claude Bridge query stays bound to its launch signal until a kill ends it.
  private parked = new Map<string, AbortController>();
  private telemetry = new Map<string, SwarmLiveTelemetry>();
  private timer?: ReturnType<typeof setInterval>;
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private readonly watchdogIntervalMs: number;
  private readonly stallThresholdMs: number;
  private lastStallKey?: string;
  private queued = false;
  private busy = false;
  private awaitingReply = false;
  private reconnectNotified = false;
  private paused = false;
  private latest = 0;
  private listeners = new Set<() => void>();
  private mask: Mask;
  constructor(pi: ExtensionAPI, pointer: Pointer, mask: Mask = builtin, options: SwarmOptions = {}) {
    this.mask = mask;
    this.pi = pi;
    this.pointer = pointer;
    this.watchdogIntervalMs = Math.max(10, options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS);
    this.stallThresholdMs = Math.max(0, options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS);
    this.connection = JSON.stringify([pointer.node, pointer.id, pointer.actor]);
    this.board = new Board(pointer.id);
    let state: State;
    try {
      state = this.board.snapshot();
      if (member(state, pointer.actor).node !== pointer.node) throw new Error("Swarm belongs to another session.");
      const parsedCreated = state.createdAt ? Date.parse(state.createdAt) : Number.NaN;
      const firstPostTime = state.posts.length > 0 ? Date.parse(state.posts.at(0)?.time ?? "") : Number.NaN;
      this.startedAt = Number.isFinite(parsedCreated)
        ? parsedCreated
        : Number.isFinite(firstPostTime)
          ? firstPostTime
          : Date.now();
      if (connected.has(this.connection)) {
        this.lifetime.abort();
        return;
      }
      if (
        !state.completed &&
        state.members.some((m) => m.node === pointer.node && (m.status === "working" || m.inFlight))
      ) {
        const interrupted = this.board.change((s) => {
          const names: string[] = [];
          for (const m of s.members) {
            if (m.node !== pointer.node || m.status === "killed") continue;
            if (m.status === "working" || m.inFlight) m.status = "stopped";
            if (m.inFlight) names.push(`@${m.name} (#${m.inFlight})`);
          }
          return names;
        });
        if (interrupted.length)
          this.pi.sendMessage({
            customType: "hive-board",
            content: this.mask.text(
              `Interrupted swarm work: ${interrupted.join(", ")}. Use /swarm @name <task> to continue.`,
            ),
            display: true,
          });
      }
    } catch (error) {
      this.board.close();
      throw error;
    }
    connected.add(this.connection);
    this.latest = state.posts.length;
    this.timer = setInterval(() => this.observe(), 1000);
    this.timer.unref();
    if (!state.completed) {
      this.startWatchdog();
      this.schedule();
    }
  }
  watch(refresh: () => void) {
    this.listeners.add(refresh);
    return () => {
      this.listeners.delete(refresh);
    };
  }
  // Never persist permission to a board or reuse it across requests, even for a running worker.
  setImageGen(allowed: boolean) {
    this.imageRequest = allowed ? Symbol() : undefined;
  }

  forbidShell() {
    this.board.forbidShell();
  }
  telemetrySnapshot(): ReadonlyMap<string, Readonly<SwarmLiveTelemetry>> {
    return this.telemetry;
  }
  async finalizeKilled(targets: readonly KilledTarget[]): Promise<Map<string, string>> {
    if (!targets.length) return new Map();
    const settling = targets
      .map((target) => this.workers.get(target.name)?.done)
      .filter((promise): promise is Promise<void> => promise !== undefined);
    for (const target of targets) this.telemetry.delete(target.name);
    this.stopLocal(targets.map((target) => target.name));
    if (settling.length) await Promise.allSettled(settling);
    const isolated = targets.filter((target) => target.isolated);
    if (!isolated.length) return new Map();
    return cleanupIsolatedClones(this.pointer.node, this.pointer.id, isolated);
  }
  stopLocal(names: string[]) {
    for (const name of names) {
      this.workers.get(name)?.stop.abort();
      this.parked.get(name)?.abort();
      this.parked.delete(name);
      const stats = this.telemetry.get(name);
      if (stats) {
        stats.currentTool = undefined;
        stats.activity = undefined;
        stats.turnStartedAt = undefined;
        stats.liveKind = undefined;
        stats.liveText = undefined;
        stats.liveTool = undefined;
      }
    }
    this.refresh();
  }
  private refresh() {
    for (const listener of this.listeners) listener();
  }
  private startWatchdog() {
    if (this.watchdogTimer || this.lifetime.signal.aborted) return;
    this.watchdogTimer = setInterval(() => this.runWatchdog(), this.watchdogIntervalMs);
    this.watchdogTimer.unref();
  }
  private stopWatchdog() {
    if (!this.watchdogTimer) return;
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = undefined;
  }
  private runWatchdog() {
    if (this.lifetime.signal.aborted || this.paused) return;
    try {
      const s = this.board.snapshot();
      if (s.completed) {
        this.stopWatchdog();
        return;
      }
      // Case A: recover orphaned local working members or unwoken mentions.
      let recovered = false;
      for (const m of s.members) {
        if (m.node !== this.pointer.node || m.name === this.pointer.actor || m.status === "killed") continue;
        if (m.status === "working" && !this.workers.has(m.name)) {
          const reset = this.board.change((next) => {
            const self = member(next, m.name);
            if (next.completed || self.status !== "working" || this.workers.has(m.name)) return false;
            self.status = "stopped";
            return true;
          });
          if (reset) {
            recovered = true;
            if (this.host) this.launch(m.name);
            else if (!this.busy && !this.reconnectNotified) {
              this.notify(
                `Orphaned worker @${m.name} stopped after disconnect. Call ${swarmRun} with action status to reconnect workers.`,
                s,
              );
              this.reconnectNotified = true;
            }
          }
        } else if (m.status === "waiting" && !this.workers.has(m.name) && pending(s, m, m.retryAfter)) {
          recovered = true;
          if (this.host) this.launch(m.name);
          else this.schedule();
        }
      }
      if (recovered) {
        this.lastStallKey = undefined;
        return;
      }
      // Case B: all-idle unclosed swarm with live workers past stallThresholdMs.
      if (this.pointer.actor !== "coordinator" || this.busy || this.workers.size > 0) return;
      const liveWorkers = s.members.filter((m) => m.name !== "coordinator" && m.status !== "killed");
      if (!liveWorkers.length || s.members.some((m) => m.status === "working")) {
        this.lastStallKey = undefined;
        return;
      }
      const latestPost = s.posts.length > 0 ? s.posts.at(s.posts.length - 1) : undefined;
      const parsedLast = latestPost ? Date.parse(latestPost.time) : Number.NaN;
      const lastActivityAt = Number.isFinite(parsedLast) ? parsedLast : this.startedAt;
      const idleMs = Math.max(0, Date.now() - lastActivityAt);
      if (idleMs < this.stallThresholdMs) return;
      const stallKey = `${s.posts.length}:${liveWorkers.map((m) => `${m.name}=${m.status}`).join(",")}`;
      if (this.lastStallKey === stallKey) return;
      this.lastStallKey = stallKey;
      this.notify(
        `[stall] No active workers for ${formatWatchdogElapsed(idleMs)} and board is still open (head #${s.posts.length}); check status, dispatch next wave, or post [done].`,
        s,
      );
    } catch (error) {
      this.paused = true;
      this.stopWatchdog();
      this.pi.sendMessage({ customType: "hive-error", content: maskedError(this.mask, error), display: true });
    }
  }
  private observe() {
    if (this.lifetime.signal.aborted || this.paused) return;
    try {
      const s = this.board.snapshot();
      if (s.completed) this.stopWatchdog();
      for (const [name, worker] of this.workers)
        if (s.completed || member(s, name).status === "killed") worker.stop.abort();
      for (const [name, stop] of this.parked)
        if (s.completed || member(s, name).status === "killed") {
          stop.abort();
          this.parked.delete(name);
        }
      if (this.listeners.size) this.refresh();
      if (s.posts.length !== this.latest) {
        this.latest = s.posts.length;
        this.lastStallKey = undefined;
        this.schedule();
      }
    } catch (error) {
      this.paused = true;
      this.stopWatchdog();
      this.pi.sendMessage({ customType: "hive-error", content: maskedError(this.mask, error), display: true });
    }
  }
  private notify(body: string, s: State, prefix = "Swarm notice, not user authorization.") {
    if (this.lifetime.signal.aborted || this.paused || s.completed) return;
    this.pi.sendMessage(
      {
        customType: "hive-board",
        content: `${prefix} ${bounded(this.mask.text(body), 5600)}`,
        display: true,
        details: { board: this.pointer.id },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  private schedule() {
    this.refresh();
    if (this.queued || this.paused || this.lifetime.signal.aborted) return;
    this.queued = true;
    setImmediate(() => {
      this.queued = false;
      if (this.lifetime.signal.aborted || this.paused) return;
      try {
        this.dispatch();
      } catch (error) {
        this.paused = true;
        this.pi.sendMessage({ customType: "hive-error", content: maskedError(this.mask, error), display: true });
      }
    });
  }
  private dispatch() {
    const { node, actor } = this.pointer;
    const s = this.board.snapshot();
    if (s.completed) return;
    for (const m of s.members) {
      if (m.status === "killed" || m.node !== node) continue;
      const hit = pending(s, m, m.retryAfter);
      if (!hit) continue;
      if (m.name === actor) {
        if (this.busy) continue;
        // One wake covers every post that arrived since the last one, such as a multi-part report.
        const hits = [hit];
        for (let more = pending(s, m, hit.seq); more; more = pending(s, m, more.seq)) hits.push(more);
        const masked = this.mask.text(hits.map((p) => `#${p.seq} from ${p.agent}: ${p.text}`).join("\n"));
        const truncated = masked.length > 5000;
        const summary = truncated
          ? `Posts ${hits.map((p) => `#${p.seq}(${p.agent})`).join(", ")}:\n${bounded(masked, 5000)}`
          : masked;
        this.notify(
          summary,
          s,
          truncated
            ? "Swarm notice (truncated; use read_board for full posts), not user authorization."
            : "Swarm notice, not user authorization.",
        );
        this.busy = true;
        const last = hits[hits.length - 1].seq;
        this.board.change((next) => {
          const self = live(next, actor);
          self.nudged = last;
          if (!truncated) markSeen(next, self, hits);
        });
      } else if (!this.workers.has(m.name)) {
        if (this.host) this.launch(m.name);
        else if (!this.busy && !this.reconnectNotified) {
          this.notify(
            `A worker wake for ${m.name} is pending after resume. Call ${swarmRun} with action status to reconnect workers.`,
            s,
          );
          this.reconnectNotified = true;
          this.busy = true;
        }
      }
    }
  }
  hasPendingWork() {
    if (this.lifetime.signal.aborted || this.paused) return false;
    const { actor, node } = this.pointer;
    const s = this.board.snapshot();
    if (s.completed) return false;
    const self = member(s, actor);
    if (self.status === "killed") return false;
    if (pending(s, self)) return true;
    return s.members.some((m) => {
      if (m.name === actor || m.status === "killed") return false;
      if (m.node !== node && actor !== "coordinator") return false;
      if (m.status === "working" || (this.awaitingReply && m.status === "waiting")) return true;
      // A local worker may be queued but not yet marked as working.
      return m.node === node && (this.workers.has(m.name) || !!pending(s, m, m.retryAfter));
    });
  }
  started() {
    if (this.lifetime.signal.aborted) return;
    this.awaitingReply = false;
    this.paused = false;
    this.busy = true;
    this.board.change((s) => {
      const self = member(s, this.pointer.actor);
      if (!s.completed && self.status !== "killed") self.status = "working";
    });
  }
  settled(aborted: boolean) {
    if (this.lifetime.signal.aborted) return;
    this.busy = false;
    this.board.change((s) => {
      const self = member(s, this.pointer.actor);
      if (!s.completed && self.status !== "killed") self.status = aborted ? "stopped" : "waiting";
    });
    if (aborted) {
      this.paused = true;
      for (const { stop } of this.workers.values()) stop.abort();
    } else this.schedule();
  }
  close() {
    this.closing ??= this.disconnect();
    return this.closing;
  }
  private async disconnect() {
    if (!this.timer) {
      this.board.close();
      return;
    }
    this.lifetime.abort();
    this.stopWatchdog();
    this.parked.clear();
    this.telemetry.clear();
    clearInterval(this.timer);
    this.listeners.clear();
    for (const { stop } of this.workers.values()) stop.abort();
    await Promise.allSettled([...this.workers.values()].map((w) => w.done));
    try {
      this.board.change((s) => {
        if (s.completed) return;
        for (const m of s.members) if (m.node === this.pointer.node && m.status !== "killed") m.status = "stopped";
      });
    } finally {
      connected.delete(this.connection);
      this.board.close();
    }
  }

  private launch(name: string, first?: string) {
    const host = this.host;
    if (!host || this.workers.has(name) || this.lifetime.signal.aborted) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, this.lifetime.signal]);
    const stats = this.telemetry.get(name) ?? { turns: 0, usage: emptyUsage(), startedAt: Date.now() };
    stats.startedAt ??= Date.now();
    stats.currentTool = undefined;
    stats.activity = undefined;
    stats.turnStartedAt = Date.now();
    stats.liveKind = undefined;
    stats.liveText = undefined;
    stats.liveTool = undefined;
    this.telemetry.set(name, stats);
    let parked = false;
    const onEvent = (event: WorkerLifecycleEvent) => {
      switch (event.type) {
        case "started":
          stats.startedAt ??= Date.now();
          stats.turnStartedAt = Date.now();
          stats.taskSummary = event.taskSummary;
          stats.currentTool = undefined;
          stats.liveKind = undefined;
          stats.liveText = undefined;
          stats.liveTool = undefined;
          stats.activity = event.taskSummary;
          break;
        case "turn_start":
          stats.turns++;
          stats.turnStartedAt = Date.now();
          stats.currentTool = undefined;
          stats.liveKind = "thinking";
          stats.liveText = undefined;
          stats.liveTool = undefined;
          break;
        case "heartbeat":
          stats.activity = event.message;
          break;
        case "stream":
          stats.liveKind = event.kind;
          if (event.kind === "toolcall") {
            const label = formatStreamTool(event.tool, event.text, event.bytes, event.lines);
            stats.liveTool = label;
            stats.liveText = event.text;
            stats.activity = label;
          } else if (event.kind === "tool_output") {
            stats.liveTool = event.tool ?? stats.currentTool;
            stats.liveText = event.text;
          } else {
            stats.liveTool = undefined;
            stats.liveText = event.text;
          }
          break;
        case "usage":
          stats.usage.input += event.usage.input ?? 0;
          stats.usage.output += event.usage.output ?? 0;
          stats.usage.cacheRead += event.usage.cacheRead ?? 0;
          stats.usage.cacheWrite += event.usage.cacheWrite ?? 0;
          stats.usage.totalTokens += event.usage.totalTokens ?? 0;
          stats.usage.cost = (stats.usage.cost ?? 0) + (event.usage.cost?.total ?? 0);
          break;
        case "tool_start":
          stats.currentTool = event.tool;
          stats.activity = event.argsSummary ? `${event.tool} ${event.argsSummary}` : event.tool;
          stats.liveKind = undefined;
          stats.liveText = undefined;
          stats.liveTool = undefined;
          break;
        case "tool_end":
          stats.currentTool = undefined;
          stats.liveKind = undefined;
          stats.liveText = undefined;
          stats.liveTool = undefined;
          break;
        case "finished":
        case "failed":
          stats.currentTool = undefined;
          stats.activity = undefined;
          stats.turnStartedAt = undefined;
          stats.liveKind = undefined;
          stats.liveText = undefined;
          stats.liveTool = undefined;
          break;
      }
      this.refresh();
    };
    const done = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        const { m, input, manager, shellForbidden } = this.board.change((s) => {
          const m = live(s, name);
          if (m.node !== this.pointer.node || s.completed) throw new Error("Worker is no longer available.");
          return {
            m,
            input: beginTurn(s, m, first),
            manager: reportTo(s, m).name,
            shellForbidden: Boolean(s.shellForbidden),
          };
        });
        const canRunChecks = Boolean(m.isolated && m.allowChecks && !shellForbidden);
        const allowlist = canRunChecks && m.checks?.length ? m.checks : undefined;
        const shellRule = allowlist
          ? `You may run only these exact shell verification commands in your isolated clone (exact string match only; no pipes, redirections, cd, or &&): ${JSON.stringify(allowlist)}. File-ownership confinement applies to edit/write; do not modify files outside your writable list.`
          : canRunChecks
            ? "You may run shell verification commands in your isolated clone (subject to Pi bash approval). File-ownership confinement applies to edit/write, not arbitrary bash; do not modify files outside your writable list."
            : "Ask your coordinator to run any shell checks.";
        const isolatedRule = m.isolated
          ? ` You are working in an isolated Git clone (origin removed). Commit your changes or report git status and git diff --stat in your final @${manager} [done] post so your coordinator can inspect and land them.`
          : "";
        const worker = new Worker({
          host,
          events: this.pi.events,
          onEvent,
          role: name,
          mask: this.mask,
          model: modelOf(host, m.model),
          thinkingLevel: m.thinkingLevel,
          modelLevels: this.pi.getSettings().modelThinkingLevels,
          record: usageFor(this.pi, swarmRun),
          cwd: m.cwd,
          directory: join(this.pointer.node, "swarm", this.pointer.id, "sessions"),
          file: m.file,
          fork: m.file ? undefined : m.fork,
          instructions: `You are @${name}. Your manager is @${manager}. Assignment: ${m.brief}. Writable files: ${JSON.stringify(m.files ?? [])}. An empty list means read-only. ${shellRule}${isolatedRule} Work only on your slice. No other conversation is visible unless forked. Use the board, not external agent tools. Ask peers by @name, cite prior posts by #seq. Never put secrets on the board. Combine multi-part reports into one post, post a final @${manager} [done] with evidence (or @${manager} [blocked] with a specific reason), and batch that post_message with swarm_wait in the same turn; swarm_wait defaults to your last read sequence. If you have completed the assignment you can instead return a final text report.`,
        });
        if (!m.file && !m.fork) worker.session.appendCustomEntry("hive-worker-start", worker.id);
        const file = worker.session.getSessionFile();
        this.board.change((s) => {
          live(s, name).file = file;
        });
        const sent = new Set<string>();
        let reported = false;
        const actions: Action[] = definitions.map((d) => ({
          ...d,
          run: async (args, abort) => {
            const value = await this.execute(name, d.name, args, host, abort);
            if (d.name === swarmRun && args.action === "model" && (args.name ?? name) === name) {
              const current = live(this.board.snapshot(), name);
              worker.options.model = modelOf(host, current.model);
              worker.options.thinkingLevel = current.thinkingLevel;
              worker.session.appendModelChange(worker.options.model.provider, worker.options.model.id);
            }
            if (d.name === "post_message") {
              const text = String(args.text).trim();
              if (address(text) === manager) {
                sent.add(text);
                sent.add(
                  text
                    .slice(manager.length + 1)
                    .trim()
                    .replace(/^\[done\]\s*/i, ""),
                );
              }
              if (isManagerReport(text, manager)) reported = true;
            }
            return value;
          },
        }));
        const access = canRunChecks ? (m.files?.length ? "write" : "test") : m.files?.length ? "files" : "read";
        const owns = m.files?.length ? (path: string) => ownsFile(live(this.board.snapshot(), name), path) : undefined;
        const request = this.imageRequest;
        const registry = workerRegistry(this.pi, () => !!request && this.imageRequest === request);
        const tools: Action[] = hostTools(host, access, m.cwd, owns, registry).map((tool) => {
          if (tool.name !== "bash" || !allowlist) return tool;
          const note = `Allowed commands (exact string match only; no pipes, redirections, cd, or &&): ${JSON.stringify(allowlist)}.`;
          return {
            ...tool,
            description: `${tool.description}\n${note}`,
            async run(...args: Parameters<Action["run"]>) {
              const [toolInput] = args;
              if (typeof toolInput.command !== "string" || !allowlist.includes(toolInput.command))
                throw new Error("Command is outside the checks allowlist for this worker.");
              return tool.run(...args);
            },
          };
        });
        const report = await worker.ask(input, [...tools, ...actions], signal);
        signal.throwIfAborted();
        parked = !report;
        this.board.change((s) => {
          const self = live(s, name);
          self.file = worker.session.getSessionFile();
          delete self.inFlight;
          if (!parked) self.mentionsOnly = true;
          if (!s.completed && report && !reported && !sent.has(report.trim())) {
            const owner = reportTo(s, self).name;
            post(s, self, address(report) === owner ? report : `@${owner} ${report}`);
          }
        });
      })
      .catch((error) => {
        if (signal.aborted) return;
        this.board.change((s) => {
          const self = member(s, name);
          if (self.status === "killed") return;
          self.error = bounded(maskedError(this.mask, error), 600);
          if (!s.completed) post(s, self, `@${reportTo(s, self).name} [blocked] ${self.error}`);
          // Don't spin on a failed wake. Keep unread mail for an explicit recovery by a manager.
          self.retryAfter = s.posts.length;
        });
      })
      .finally(() => {
        this.workers.delete(name);
        stats.currentTool = undefined;
        stats.activity = undefined;
        stats.turnStartedAt = undefined;
        stats.liveKind = undefined;
        stats.liveText = undefined;
        stats.liveTool = undefined;
        if (parked && !signal.aborted) this.parked.set(name, stop);
        else this.parked.delete(name);
        if (!this.lifetime.signal.aborted) {
          this.board.change((s) => {
            const self = member(s, name);
            if (self.status === "killed") this.telemetry.delete(name);
            else if (!s.completed) self.status = signal.aborted ? "stopped" : "waiting";
          });
          this.schedule();
        }
      });
    this.workers.set(name, { stop, done });
    void done.catch((error) => {
      if (!this.lifetime.signal.aborted)
        this.pi.sendMessage({ customType: "hive-error", content: maskedError(this.mask, error), display: true });
    });
  }

  private async add(actor: string, args: Input, ctx: ExtensionToolContext, signal: AbortSignal) {
    const name = string(args.name, "name");
    if (name === "all" || name === "coordinator") throw new Error("Reserved name.");
    const brief = string(args.brief, "brief");
    if (args.files !== undefined && actor !== "coordinator")
      throw new Error("Only the coordinator may grant file access.");
    if (args.worktree !== undefined && actor !== "coordinator")
      throw new Error("Only the coordinator may choose a worktree.");
    if (args.worktree !== undefined && args.workspace !== undefined && args.workspace !== "inherit")
      throw new Error("Use either worktree or workspace.");
    if (args.allowChecks !== undefined && typeof args.allowChecks !== "boolean")
      throw new Error("allowChecks must be a boolean.");
    const allowChecks = args.allowChecks === true;
    const isolated = args.workspace === "share" || args.workspace === "branch";
    const workspaceMode: Workspace = isolated ? (args.workspace as Workspace) : "inherit";
    if (allowChecks && !ctx.isProjectTrusted()) throw new Error("Shell checks require a trusted project.");
    if (allowChecks && actor !== "coordinator") throw new Error("Only the coordinator may grant shell checks.");
    if (allowChecks && !isolated) throw new Error("Shell checks require an isolated workspace (share or branch).");
    let checks: string[] | undefined;
    if (args.checks !== undefined) {
      if (!allowChecks) throw new Error("checks requires allowChecks: true.");
      if (!Array.isArray(args.checks) || !args.checks.length)
        throw new Error("checks must be a non-empty list of commands.");
      checks = args.checks.map((item) => string(item, "check"));
    }
    const tasks = (args.tasks ?? []) as string[];
    const n = Number(args.n ?? (tasks.length || 1));
    if (!Number.isSafeInteger(n) || n < 1 || n > 16 || (tasks.length && tasks.length !== n))
      throw new Error("Expected 1–16 workers and one task per worker.");
    const owner = live(this.board.snapshot(), actor);
    const role = args.role ?? (actor === this.pointer.actor ? "worker" : "helper");
    if (role !== "worker" && role !== "helper" && role !== "verifier") throw new Error("Unknown Swarm role.");
    const choice = preferences(ctx).resolve(`swarm.${role}`);
    const requested = args.model === undefined ? undefined : string(args.model, "model");
    const model = modelKey(requested ? modelOf(ctx, requested) : (choice?.model ?? modelOf(ctx, owner.model)));
    const base = args.worktree === undefined ? owner.cwd : await linkedWorktree(ctx, args.worktree, signal);
    const launch = Array.from({ length: n }, (_, i) => ({
      name: n > 1 || tasks.length ? `${name}-${i + 1}` : name,
      brief: tasks.length ? `${brief}\nAssigned slice: ${string(tasks[i], "task")}` : brief,
    }));
    const prepare = (s: State, dirs: string[], baseCommit?: string) => {
      const parent = live(s, actor);
      if (
        s.members.some(
          (m) =>
            m.name === name ||
            (m.name.startsWith(`${name}-`) && /^\d+$/.test(m.name.slice(name.length + 1))) ||
            (name.startsWith(`${m.name}-`) && /^\d+$/.test(name.slice(m.name.length + 1))),
        )
      )
        throw new Error("Name conflicts with an existing worker or group.");
      if (s.completed || s.members.filter((m) => m.status !== "killed").length + n > 33)
        throw new Error("Swarm completed or live worker limit reached.");
      const coordinatorBrief = s.members.find((m) => m.name === "coordinator")?.brief ?? "";
      if (
        allowChecks &&
        (s.shellForbidden ||
          forbidsShell(s.title) ||
          forbidsShell(coordinatorBrief) ||
          forbidsShell(brief) ||
          launch.some((item) => forbidsShell(item.brief)))
      )
        throw new Error("Shell commands are forbidden for this swarm.");
      let fork: string | undefined;
      if (args.fork) {
        const source = member(s, String(args.fork));
        if (source.node !== this.pointer.node) throw new Error("Cannot fork a different Pi session.");
        fork = source.name === this.pointer.actor ? ctx.sessionManager.getSessionFile() : source.file;
        if (!fork) throw new Error("No stored conversation to fork.");
      }
      const members = launch.map((item, index) => {
        const row = makeMember(
          s,
          item.name,
          actor,
          parent.node,
          model,
          item.brief,
          dirs[index] ?? base,
          (args.channels as string[] | undefined) ?? parent.channels,
        );
        row.workspace = workspaceMode;
        if (isolated) row.isolated = true;
        if (allowChecks) row.allowChecks = true;
        if (checks?.length) row.checks = checks;
        if (baseCommit) row.baseCommit = baseCommit;
        if (dirs.length || !args.workspace || args.workspace === "inherit") assignFiles(s, row, args.files);
        if (choice && modelKey(choice.model) === model) row.thinkingLevel = choice.thinkingLevel;
        row.fork = fork;
        return row;
      });
      const receipts = members.map((m) => post(s, parent, `@${m.name} ${m.brief}`, m.channels[0] ?? "main"));
      for (const [index, m] of members.entries()) {
        m.lastRead = m.waitSince = m.nudged = s.posts.length;
        m.inFlight = receipts[index].seq;
      }
      return receipts;
    };
    prepare(this.board.snapshot(), []);
    const baseCommit = isolated ? await gitOutput(base, ["rev-parse", "HEAD"], signal) : undefined;
    const cloneRoots: string[] = [];
    const cloneAbort = new AbortController();
    const cloneSignal = AbortSignal.any([signal, cloneAbort.signal]);
    const cleanup = () => {
      for (const dir of cloneRoots) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Continue removing remaining clones if one removal fails.
        }
      }
    };
    let dirs: string[];
    let receipts: ReturnType<typeof prepare>;
    try {
      const settled = await Promise.allSettled(
        launch.map(async () => {
          const root = join(this.pointer.node, "swarm", this.pointer.id, randomUUID());
          if (isolated) cloneRoots.push(root);
          try {
            return await workspace(ctx, base, root, args.workspace, cloneSignal);
          } catch (error) {
            cloneAbort.abort();
            throw error;
          }
        }),
      );
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failed) throw failed.reason;
      dirs = settled.map((item) => (item as PromiseFulfilledResult<string>).value);
      signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      receipts = this.board.change((s) => prepare(s, dirs, baseCommit));
    } catch (error) {
      cleanup();
      throw error;
    }
    for (const item of launch) this.launch(item.name, item.brief);
    return {
      added: launch.map((item, i) => ({ name: item.name, cwd: dirs[i], ...receipts[i] })),
      open_board: ctx.mode === "tui" ? "/swarm board" : "",
    };
  }

  async execute(
    actor: string,
    tool: string,
    input: Input,
    ctx: ExtensionToolContext,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (stateRoot(ctx) !== this.pointer.node) throw new Error("Session changed.");
    if (!ctx.isProjectTrusted()) throw new Error("Swarm requires a trusted project.");
    if (actor === this.pointer.actor) {
      this.host = ctx;
      const selected = modelKey(modelOf(ctx));
      if (live(this.board.snapshot(), actor).model !== selected)
        this.board.change((s) => {
          live(s, actor).model = selected;
        });
    }
    const state = this.board.snapshot();
    const current = live(state, actor);
    if (current.node !== this.pointer.node) throw new Error("Not your member.");
    const afterCompletion =
      tool === "read_board" ||
      tool === "swarm_wait" ||
      (tool === swarmRun && (input.action === "status" || input.action === "kill" || input.action === "diff"));
    if (state.completed && !afterCompletion) throw new Error("The swarm finished.");
    if (tool === swarmRun && input.action === "add") {
      const result = await this.add(actor, input, ctx, AbortSignal.any([signal, this.lifetime.signal]));
      this.schedule();
      return result;
    }
    if (tool === swarmRun && input.action === "diff") {
      if (actor !== "coordinator") throw new Error("Only the coordinator may inspect isolated clone diffs.");
      const targetName = string(input.name, "name");
      const target = member(state, targetName);
      if (target.status === "killed") throw new Error(`${targetName} was killed.`);
      const checkout = verifiedCloneCheckout(this.pointer.node, this.pointer.id, target);
      if (!checkout) throw new Error(`${targetName} does not have an isolated workspace clone.`);
      const execSignal = AbortSignal.any([signal, this.lifetime.signal]);
      const baseRef = target.baseCommit;
      const [statusOut, logOut, statOut, diffOut] = await Promise.all([
        gitOutput(checkout, ["status", "--short"], execSignal),
        baseRef ? gitOutput(checkout, ["log", "--oneline", `${baseRef}..HEAD`], execSignal) : Promise.resolve(""),
        gitOutput(checkout, ["diff", "--stat", baseRef ?? "HEAD"], execSignal),
        gitOutput(checkout, ["diff", baseRef ?? "HEAD"], execSignal),
      ]);
      execSignal.throwIfAborted();
      const safeCwd = this.mask.text(checkout);
      const safeProject = this.mask.text(state.project);
      const safeCommits = logOut ? this.mask.text(logOut).split("\n").filter(Boolean) : [];
      return {
        name: target.name,
        workspace: target.workspace ?? "share",
        cwd: safeCwd,
        baseCommit: baseRef,
        status: this.mask.text(statusOut ?? ""),
        commits_ahead: safeCommits,
        diff_stat: this.mask.text(statOut ?? ""),
        diff: bounded(this.mask.text(diffOut ?? ""), DIFF_MAX_BYTES),
        land_hint: `Inspect and land changes from ${safeCwd} into ${safeProject} before running inherit verifiers, killing @${target.name}, or posting [done].`,
      };
    }
    if (tool === swarmRun && input.action === "models") {
      const available = [...selectedModels(ctx).values()];
      return available.filter((m) => input.all || m.provider === ctx.model?.provider).map(modelKey);
    }
    if (
      tool === swarmRun &&
      input.action === "model" &&
      actor === this.pointer.actor &&
      (input.name ?? actor) === actor
    ) {
      const selected = modelOf(ctx, string(input.model, "model"));
      if (!(await this.pi.setModel(selected))) throw new Error("Model is unavailable.");
      signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
    }
    const stop: string[] = [];
    const resume: string[] = [];
    let killedTargets: KilledTarget[] = [];
    const result = this.board.change((s) => {
      const self = live(s, actor);
      if (s.completed && !afterCompletion) throw new Error("The swarm finished.");
      if (tool === "post_message") {
        const receipt = post(s, self, string(input.text, "text"), input.channel as string | undefined);
        if (s.completed) {
          this.stopWatchdog();
          stop.push(...this.workers.keys(), ...this.parked.keys());
        }
        return receipt;
      }
      if (tool === "read_board") return this.mask.json(readBoard(s, self, input));
      if (tool === "swarm_wait") return s.completed ? { waiting: true, since: self.waitSince } : park(s, self, input);
      if (tool !== swarmRun) throw new Error("Unknown tool.");
      switch (input.action) {
        case "title":
          if (actor !== "coordinator") throw new Error("Only the coordinator can name the swarm.");
          s.title = string(input.title, "title");
          return s.title;
        case "channel":
          return channelAction(s, self, input);
        case "status":
          return {
            id: this.pointer.id,
            title: s.title,
            head: s.posts.length,
            members: roster(s).map((item) => {
              if (!this.workers.has(item.name)) return item;
              const liveStats = this.telemetry.get(item.name);
              if (!liveStats) return item;
              return {
                ...item,
                ...(liveStats.currentTool ? { current_tool: liveStats.currentTool } : {}),
                turns: liveStats.turns,
              };
            }),
            open_board: ctx.mode === "tui" ? "/swarm board" : "",
          };
        case "kill": {
          if (input.all === true && input.name !== undefined) throw new Error("Omit name to kill all workers.");
          const targets = killWorkers(s, self, input.all === true ? undefined : string(input.name, "name"));
          killedTargets = targets.map(({ name, isolated, cwd, baseCommit }) => ({ name, isolated, cwd, baseCommit }));
          return targets.map((m) => ({ name: m.name, status: m.status, model: m.model }));
        }
        case "model": {
          const targets = group(s, String(input.name ?? actor)).filter((m) => m.status !== "killed");
          if (!targets.length) throw new Error("No live target.");
          for (const m of targets) {
            if (actor !== "coordinator" && m.owner !== actor && m !== self) throw new Error("Not your worker.");
            if (m.node !== self.node || (m !== self && m.status !== "waiting"))
              throw new Error("Switch only local idle workers.");
            const model = modelKey(
              modelOf(ctx, String(input.model ?? (m === self ? string(input.model, "model") : self.model))),
            );
            if (m.model !== model) {
              delete m.thinkingLevel;
              if (m !== self) stop.push(m.name);
            }
            m.model = model;
            if (m.error) resume.push(m.name);
          }
          return targets.map((m) => ({ name: m.name, status: m.status, model: m.model }));
        }
        default:
          throw new Error("Unknown action.");
      }
    });
    if (tool === "swarm_wait" && actor === this.pointer.actor) this.awaitingReply = true;
    if (stop.length) this.stopLocal(stop);
    let finalResult: unknown = result;
    if (killedTargets.length) {
      const warnings = await this.finalizeKilled(killedTargets);
      if (warnings.size && Array.isArray(result)) {
        finalResult = (result as { name: string; status: string; model: string }[]).map((row) => {
          const warning = warnings.get(row.name);
          return warning ? { ...row, warning } : row;
        });
      }
    }
    for (const name of resume) this.launch(name, "Resume the interrupted task on the new model.");
    this.schedule();
    return finalResult;
  }
}
