import { relative } from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import type { RunMode, RunSnapshot, RunStatus, WorkerSnapshot, WorkerState } from "../runtime/run-observer.ts";
import type { HistoryStep } from "../runtime/session-history.ts";

type Part = string | [ThemeColor, string];
type Line = string | Part[];

export type ViewerPane = "roster" | "trajectory";

export interface ViewerCursor {
  pane: ViewerPane;
  workerId?: string;
  zoom: boolean;
  follow: boolean;
  expandSteps: boolean;
  expandedSteps: Set<number>;
  rosterScroll: number;
  trajectoryScroll: number;
}

export interface RunPosition {
  readonly index: number;
  readonly total: number;
}

export type ScreenHitTarget =
  | { kind: "roster"; workerId: string }
  | { kind: "step"; stepIndex: number }
  | { kind: "pane"; pane: ViewerPane };

export interface ScreenHitMap {
  readonly rows: readonly (ScreenHitTarget | undefined)[];
  readonly rosterRange?: { start: number; end: number };
  readonly trajectoryRange?: { start: number; end: number };
}

export interface RenderedScreen {
  readonly lines: string[];
  readonly orderedIds: readonly string[];
  readonly selectedIndex: number;
  readonly selectedWorkerId?: string;
  readonly effectiveZoom: boolean;
  readonly rosterScroll: number;
  readonly trajectoryScroll: number;
  readonly maxTrajectoryScroll: number;
  readonly rosterPage: number;
  readonly trajectoryPage: number;
  readonly totalSteps: number;
  readonly hitMap: ScreenHitMap;
}

export interface OrderedWorker {
  readonly worker: WorkerSnapshot;
  readonly depth: number;
}

export const workerStatusColors = {
  working: "success",
  waiting: "mdLink",
  done: "success",
  failed: "error",
  killed: "error",
} as const satisfies Record<WorkerState, ThemeColor>;

export const workerStatusIcons = {
  working: "●",
  waiting: "○",
  done: "✓",
  failed: "×",
  killed: "×",
} as const satisfies Record<WorkerState, string>;

export const runStatusColors = {
  running: "success",
  completed: "success",
  failed: "error",
  aborted: "warning",
} as const satisfies Record<RunStatus, ThemeColor>;

function clean(value: string): string {
  return stripTerminalSequences(value).replaceAll("\r", "");
}

export function plainText(value: string): string {
  return replaceControlCharacters(clean(value));
}

function renderLine(line: Line, theme: Theme, mask: Mask): string {
  const parts = typeof line === "string" ? [line] : line;
  const raw = parts.map((part) => (typeof part === "string" ? part : part[1])).join("");
  const masked = mask.text(raw);
  // Mask the entire row before adding trusted theme escapes so patterns spanning parts stay redacted.
  if (!theme || masked !== raw) return plainText(masked);
  return parts
    .map((part) => (typeof part === "string" ? plainText(part) : theme.fg(part[0], plainText(part[1]))))
    .join("");
}

function wrapped(text: string, width: number, mask: Mask, indent: number): string[] {
  const pad = " ".repeat(Math.min(indent, Math.max(0, width - 1)));
  return wrapTextWithAnsi(clean(mask.text(text)), Math.max(1, width - pad.length)).map((line) => pad + line);
}

export function formatTokens(count: number): string {
  if (count <= 0) return "";
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

export function formatCost(cost?: number): string {
  if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return "";
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
}

export function formatElapsed(startedAt: number, finishedAt?: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor(((finishedAt ?? now) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${minutes}m${String(rem).padStart(2, "0")}s`;
}

export function workerElapsed(worker: WorkerSnapshot, now = Date.now()): string {
  return formatElapsed(worker.startedAt, worker.state === "working" ? undefined : worker.updatedAt, now);
}

export function runModeLabel(mode: RunMode): string {
  return mode === "boost" ? "Boost" : "Teamwork";
}

export function formatRunTitle(mode: RunMode, route: string): string {
  const label = runModeLabel(mode);
  const cleanRoute = route.trim();
  if (!cleanRoute || cleanRoute.toLowerCase() === mode) return label;
  return `${label} · ${cleanRoute}`;
}

export function totalUsage(workers: readonly WorkerSnapshot[]) {
  let turns = 0;
  let totalTokens = 0;
  let cacheWrite = 0;
  let cost = 0;
  let working = 0;
  for (const worker of workers) {
    turns += worker.turns;
    totalTokens += worker.usage.totalTokens;
    cacheWrite += worker.usage.cacheWrite;
    cost += worker.usage.cost ?? 0;
    if (worker.state === "working") working += 1;
  }
  return { turns, totalTokens, cacheWrite, cost, working };
}

export function orderWorkers(workers: readonly WorkerSnapshot[]): OrderedWorker[] {
  const byId = new Map(workers.map((worker) => [worker.id, worker]));
  const children = new Map<string, WorkerSnapshot[]>();
  const roots: WorkerSnapshot[] = [];
  for (const worker of workers) {
    if (worker.parentId && worker.parentId !== worker.id && byId.has(worker.parentId)) {
      const list = children.get(worker.parentId);
      if (list) list.push(worker);
      else children.set(worker.parentId, [worker]);
    } else {
      roots.push(worker);
    }
  }
  const ordered: OrderedWorker[] = [];
  const visited = new Set<string>();
  const visit = (worker: WorkerSnapshot, depth: number) => {
    if (visited.has(worker.id)) return;
    visited.add(worker.id);
    ordered.push({ worker, depth });
    for (const child of children.get(worker.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const worker of workers) visit(worker, 0);
  return ordered;
}

function clampWindow(length: number, size: number, index: number, currentScroll: number): number {
  const maxStart = Math.max(0, length - size);
  let start = Math.max(0, Math.min(maxStart, currentScroll));
  if (index < start) start = index;
  else if (index >= start + size) start = Math.max(0, index - size + 1);
  return Math.max(0, Math.min(maxStart, start));
}

function firstLine(value: string): string {
  return plainText(value.slice(0, 400)).replace(/\s+/g, " ").trim();
}

function liveStepsFor(worker: WorkerSnapshot, diskSteps: readonly HistoryStep[], now: number): HistoryStep[] {
  const steps = diskSteps.map((step) => ({ ...step }));
  if (worker.state === "working") {
    if (steps.length === 0 && worker.taskSummary) {
      steps.push({ label: "Assignment", body: worker.taskSummary });
    }
    const turnAge = worker.turnStartedAt !== undefined ? formatElapsed(worker.turnStartedAt, undefined, now) : "";
    const ageSuffix = turnAge ? ` · ${turnAge}` : "";
    if (worker.currentTool) {
      const pendingLabel = `${worker.currentTool} · pending`;
      const existing = steps.find((step) => step.label === pendingLabel);
      if (existing) {
        if (worker.liveKind === "tool_output" && worker.liveText) {
          existing.body = existing.body ? `${existing.body}\n${worker.liveText}` : worker.liveText;
        }
      } else {
        steps.push({
          tool: worker.currentTool,
          label: pendingLabel,
          body: worker.liveKind === "tool_output" && worker.liveText ? worker.liveText : (worker.activity ?? ""),
        });
      }
    } else if (worker.liveKind === "toolcall" && worker.liveTool) {
      steps.push({
        label: `${worker.liveTool}${ageSuffix} · pending`,
        body: worker.liveText ?? "",
      });
    } else if (worker.liveKind === "text") {
      steps.push({
        label: `writing${ageSuffix} · pending`,
        body: worker.liveText ?? "",
      });
    } else {
      const base = worker.activity && worker.activity !== "thinking" ? worker.activity : "thinking";
      steps.push({
        label: `${base}${ageSuffix} · pending`,
        body: worker.liveText ?? "",
      });
    }
  } else if (steps.length === 0 && worker.error) {
    steps.push({ label: "error", body: worker.error });
  }
  return steps;
}

function renderTitle(run: RunSnapshot, now: number, runPosition?: RunPosition): Line {
  const { turns, totalTokens, cacheWrite, cost, working } = totalUsage(run.workers);
  const pos = runPosition && runPosition.total > 1 ? ` [${runPosition.index + 1}/${runPosition.total}]` : "";
  const parts: Part[] = [
    ["accent", `${formatRunTitle(run.mode, run.route)}${pos}`],
    ["muted", " · "],
    [runStatusColors[run.status], run.status],
  ];
  const stats: string[] = [];
  if (run.workers.length > 0) {
    stats.push(
      run.status === "running"
        ? `${working}/${run.workers.length} working`
        : `${run.workers.length} ${run.workers.length === 1 ? "worker" : "workers"}`,
    );
  }
  if (turns > 0) stats.push(`${turns}t`);
  const tok = formatTokens(totalTokens);
  if (tok) stats.push(tok);
  const cw = formatTokens(cacheWrite);
  if (cw) stats.push(`cw ${cw}`);
  const usd = formatCost(cost);
  if (usd) stats.push(usd);
  stats.push(formatElapsed(run.startedAt, run.finishedAt, now));
  parts.push(["muted", ` · ${stats.join(" · ")}`]);
  return parts;
}

function workerMetaLine(
  run: RunSnapshot,
  worker: WorkerSnapshot,
  modelLabel: (worker: WorkerSnapshot) => string,
  now: number,
): Line | undefined {
  const stats: string[] = [];
  if (worker.turns > 0) stats.push(`${worker.turns} ${worker.turns === 1 ? "turn" : "turns"}`);
  const u = worker.usage;
  const tokIn = formatTokens(u.input);
  const tokOut = formatTokens(u.output);
  const tokCr = formatTokens(u.cacheRead);
  const tokCw = formatTokens(u.cacheWrite);
  if (tokIn || tokOut || tokCr || tokCw) {
    const breakdown = [`in ${tokIn || "0"}`, `out ${tokOut || "0"}`];
    if (tokCr) breakdown.push(`cr ${tokCr}`);
    if (tokCw) breakdown.push(`cw ${tokCw}`);
    stats.push(breakdown.join(" "));
  }
  const usd = formatCost(u.cost);
  if (usd) stats.push(usd);
  stats.push(workerElapsed(worker, now));
  const model = modelLabel(worker);
  if (model) stats.push(model);
  if (worker.cwd && worker.cwd !== run.cwd) {
    const rel = relative(run.cwd, worker.cwd);
    stats.push(`cwd ${rel && !rel.startsWith("..") ? rel : worker.cwd}`);
  }
  return stats.length > 0 ? [["muted", stats.join(" · ")]] : undefined;
}

export function renderRunScreen(
  run: RunSnapshot,
  cursor: ViewerCursor,
  readSteps: (worker: WorkerSnapshot) => readonly HistoryStep[],
  modelLabel: (worker: WorkerSnapshot) => string,
  mask: Mask,
  theme: Theme,
  width: number,
  height: number,
  now = Date.now(),
  runPosition?: RunPosition,
): RenderedScreen {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const ordered = orderWorkers(run.workers);
  const orderedIds = ordered.map((entry) => entry.worker.id);
  let selectedIndex = cursor.workerId ? orderedIds.indexOf(cursor.workerId) : -1;
  if (selectedIndex < 0 && ordered.length > 0) selectedIndex = 0;
  const selected = selectedIndex >= 0 ? ordered[selectedIndex].worker : undefined;

  const rule: Line = [["borderMuted", "─".repeat(safeWidth)]];
  const effectiveZoom = cursor.zoom || safeHeight < 16;
  const lines: Line[] = [];
  const hitRows: (ScreenHitTarget | undefined)[] = [];
  const pushRow = (line: Line, hit?: ScreenHitTarget) => {
    lines.push(line);
    hitRows.push(hit);
  };

  let rosterScroll = cursor.rosterScroll;
  let trajectoryScroll = cursor.trajectoryScroll;
  let maxTrajectoryScroll = 0;
  let rosterPage = 1;
  let trajectoryPage = Math.max(1, safeHeight - 6);
  let totalSteps = 0;
  let rosterRange: { start: number; end: number } | undefined;
  let trajectoryRange: { start: number; end: number } | undefined;

  const footerLines: Line[] = [];
  const position = selected
    ? `Worker ${selectedIndex + 1}/${ordered.length}: ${selected.label} (${selected.state})`
    : "No workers";
  const expandHint = cursor.expandSteps ? "Ctrl+O collapse" : "Ctrl+O expand";
  const runHint = runPosition && runPosition.total > 1 ? " · < > run" : "";
  const keys = effectiveZoom
    ? `[ ] worker · ↑/↓ · ${expandHint} · f follow${runHint} · esc`
    : `tab · ↑/↓ · enter zoom · ${expandHint} · f · z${runHint} · esc`;
  footerLines.push(rule, [["muted", position]], [["muted", `  ${keys}`]]);
  const bodyRoom = Math.max(1, safeHeight - footerLines.length);

  if (!effectiveZoom) {
    pushRow(renderTitle(run, now, runPosition));
    const remaining = Math.max(2, bodyRoom - 1);
    const maxRosterRows = Math.max(1, Math.min(Math.floor(remaining / 3) + 1, Math.max(1, ordered.length)));
    const rosterCapacity = Math.max(1, Math.min(maxRosterRows, remaining - 3));
    rosterPage = rosterCapacity;

    const counts = new Map<WorkerState, number>();
    for (const { worker } of ordered) counts.set(worker.state, (counts.get(worker.state) ?? 0) + 1);
    const summary = Array.from(counts, ([state, count]) => `${count} ${state}`).join(", ");
    pushRow(rule);
    pushRow(
      [
        [cursor.pane === "roster" ? "accent" : "text", "Roster"],
        ["muted", ` · ${ordered.length}${summary ? ` · ${summary}` : ""}`],
      ],
      { kind: "pane", pane: "roster" },
    );

    const rosterStartRow = lines.length;
    if (ordered.length === 0) {
      pushRow([["muted", "  No workers yet"]], { kind: "pane", pane: "roster" });
      rosterScroll = 0;
    } else {
      rosterScroll = clampWindow(ordered.length, rosterCapacity, selectedIndex, cursor.rosterScroll);
      const maxLabelCap = safeWidth < 60 ? 18 : 28;
      const labelWidth = Math.min(
        maxLabelCap,
        ordered.reduce((max, { worker, depth }) => Math.max(max, Math.min(depth, 4) * 2 + worker.label.length), 0),
      );
      for (let i = rosterScroll; i < Math.min(ordered.length, rosterScroll + rosterCapacity); i++) {
        const { worker, depth } = ordered[i];
        const isSelected = i === selectedIndex;
        const active = cursor.pane === "roster" && isSelected;
        const indent = "  ".repeat(Math.min(depth, 4));
        const nameText = truncateToWidth(`${indent}${worker.label}`, maxLabelCap, "…").padEnd(labelWidth);
        const metrics: string[] = [];
        if (worker.turns > 0) metrics.push(`${worker.turns}t`);
        const tok = formatTokens(worker.usage.totalTokens);
        if (tok) metrics.push(tok);
        const usd = formatCost(worker.usage.cost);
        if (usd) metrics.push(usd);
        metrics.push(workerElapsed(worker, now));
        const row: Part[] = [
          [active ? "accent" : "text", `${isSelected ? "> " : "  "}`],
          [workerStatusColors[worker.state], `${workerStatusIcons[worker.state]} `],
          [active ? "accent" : "text", `${nameText}  `],
          [workerStatusColors[worker.state], worker.state.padEnd(7)],
          ["muted", `  ${metrics.join(" ")}`],
        ];
        const liveDetail = worker.liveTool ?? worker.activity;
        if (liveDetail) row.push(["muted", `  ${liveDetail}`]);
        else if (worker.error) row.push(["error", `  ${worker.error}`]);
        if (safeWidth >= 96) {
          const model = modelLabel(worker);
          if (model) row.push(["muted", `  ${model}`]);
        }
        pushRow(row, { kind: "roster", workerId: worker.id });
      }
    }
    rosterRange = { start: rosterStartRow, end: lines.length };
  }

  // Trajectory pane (shared between split and zoomed layouts).
  const trajHeader: Line[] = [];
  if (selected) {
    const tok = formatTokens(selected.usage.totalTokens);
    const usd = formatCost(selected.usage.cost);
    const tail = [selected.turns > 0 ? `${selected.turns}t` : "", tok, usd, workerElapsed(selected, now)]
      .filter(Boolean)
      .join(" · ");
    const pos = runPosition && runPosition.total > 1 ? ` [${runPosition.index + 1}/${runPosition.total}]` : "";
    if (effectiveZoom) {
      trajHeader.push([
        ["accent", `${runModeLabel(run.mode)}${pos} › ${selected.label}`],
        ["muted", " · "],
        [workerStatusColors[selected.state], selected.state],
        ...(tail ? ([["muted", ` · ${tail}`]] as Part[]) : []),
      ]);
    } else {
      pushRow(rule);
      trajHeader.push([
        [cursor.pane === "trajectory" ? "accent" : "text", `Trajectory · ${selected.label}`],
        ["muted", " · "],
        [workerStatusColors[selected.state], selected.state],
        ...(tail ? ([["muted", ` · ${tail}`]] as Part[]) : []),
      ]);
    }
    const compactHeight = bodyRoom < 6;
    if (!compactHeight) {
      const meta = workerMetaLine(run, selected, modelLabel, now);
      if (meta) trajHeader.push(meta);
    }
    if (selected.error) trajHeader.push([["error", selected.error]]);

    let steps: HistoryStep[];
    let historyError = false;
    try {
      steps = liveStepsFor(selected, readSteps(selected), now);
    } catch {
      steps = [];
      historyError = true;
    }
    totalSteps = steps.length;
    if (!compactHeight) {
      const tools = [...new Set(steps.flatMap((step) => (step.tool ? [step.tool] : [])))];
      if (tools.length > 0) trajHeader.push([["muted", `Tools: ${tools.join(", ")}`]]);
    }

    for (const row of trajHeader) pushRow(row, { kind: "pane", pane: "trajectory" });

    const trajRoom = Math.max(1, bodyRoom - lines.length);
    trajectoryPage = trajRoom;
    const trajStartRow = lines.length;

    const visualRows: { line: Line; stepIndex?: number }[] = [];
    if (historyError) {
      visualRows.push({ line: [["error", "Worker history unavailable."]] });
    } else if (steps.length === 0) {
      visualRows.push({ line: [["muted", "  No steps recorded."]] });
    } else {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const tone: ThemeColor =
          step.label === "error" || step.label.endsWith(" · failed")
            ? "error"
            : / · (pending|interrupted)$/.test(step.label)
              ? "warning"
              : "accent";
        const labelPart: Part = [tone, `● ${step.label}`];
        const isExpanded = cursor.expandSteps || cursor.expandedSteps.has(i);
        if (isExpanded && step.body.trim()) {
          visualRows.push({ line: [labelPart], stepIndex: i });
          for (const bodyLine of wrapped(step.body, safeWidth, mask, 2)) {
            visualRows.push({ line: bodyLine, stepIndex: i });
          }
        } else {
          const preview = firstLine(step.body);
          visualRows.push({
            line: preview ? [labelPart, "  ", preview] : [labelPart],
            stepIndex: i,
          });
        }
      }
    }

    maxTrajectoryScroll = Math.max(0, visualRows.length - trajRoom);
    trajectoryScroll = cursor.follow
      ? maxTrajectoryScroll
      : Math.max(0, Math.min(maxTrajectoryScroll, cursor.trajectoryScroll));
    for (const item of visualRows.slice(trajectoryScroll, trajectoryScroll + trajRoom)) {
      pushRow(
        item.line,
        item.stepIndex !== undefined
          ? { kind: "step", stepIndex: item.stepIndex }
          : { kind: "pane", pane: "trajectory" },
      );
    }
    trajectoryRange = { start: trajStartRow, end: Math.max(trajStartRow + 1, bodyRoom) };
  } else {
    if (!effectiveZoom) pushRow(rule);
    pushRow([["muted", "  Waiting for workers…"]], { kind: "pane", pane: "trajectory" });
    trajectoryScroll = 0;
  }

  while (lines.length < bodyRoom) pushRow("");
  lines.length = bodyRoom;
  hitRows.length = bodyRoom;
  for (const row of footerLines) pushRow(row);

  return {
    lines: lines
      .slice(0, safeHeight)
      .map((line) => (line === "" ? "" : truncateToWidth(renderLine(line, theme, mask), safeWidth, "…"))),
    orderedIds,
    selectedIndex,
    selectedWorkerId: selected?.id,
    effectiveZoom,
    rosterScroll,
    trajectoryScroll,
    maxTrajectoryScroll,
    rosterPage,
    trajectoryPage,
    totalSteps,
    hitMap: {
      rows: hitRows.slice(0, safeHeight),
      rosterRange,
      trajectoryRange,
    },
  };
}
