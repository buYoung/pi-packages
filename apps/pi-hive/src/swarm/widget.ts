import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import type { Member, State } from "./board.ts";
import type { Swarm, SwarmLiveTelemetry } from "./runtime.ts";
import { formatCost, formatElapsed, formatTokens, liveActivity, plain, statusColors, statusIcons } from "./screen.ts";

export interface SwarmWidgetOptions {
  getSwarm: () => Swarm | undefined;
  getMask: () => Mask;
  onOpen: (memberName?: string) => void;
  tui: TUI;
  theme: Theme;
}

interface WidgetTarget {
  memberName?: string;
}

const MAX_WIDGET_WORKERS = 4;

function selectWidgetWorkers(
  members: readonly Member[],
  telemetry: ReadonlyMap<string, Readonly<SwarmLiveTelemetry>>,
  limit: number,
): readonly Member[] {
  const workers = members.filter((m) => m.name !== "coordinator");
  if (workers.length <= limit) return workers;
  const rank = (member: Member) => {
    if (member.status === "working") return 3;
    if (member.status === "waiting" || member.status === "stopped") {
      const live = telemetry.get(member.name);
      return live && live.turns > 0 ? 2 : 1;
    }
    return 0;
  };
  const score = (member: Member) => {
    const live = telemetry.get(member.name);
    return live?.turnStartedAt ?? live?.startedAt ?? 0;
  };
  const prioritized = [...workers].sort((a, b) => rank(b) - rank(a) || score(b) - score(a));
  const picked = new Set(prioritized.slice(0, limit).map((m) => m.name));
  return workers.filter((m) => picked.has(m.name));
}

function formatSwarmHeader(
  state: State,
  startedAt: number,
  telemetry: ReadonlyMap<string, Readonly<SwarmLiveTelemetry>>,
  theme: Theme,
  mask: Mask,
  width: number,
  now: number,
): string {
  const workers = state.members.filter((m) => m.name !== "coordinator");
  const liveWorkers = workers.filter((m) => m.status !== "killed");
  const working = liveWorkers.filter((m) => m.status === "working").length;
  let turns = 0;
  let totalTokens = 0;
  let cost = 0;
  for (const stats of telemetry.values()) {
    turns += stats.turns;
    totalTokens += stats.usage.totalTokens;
    cost += stats.usage.cost ?? 0;
  }
  const rawTitle = plain(mask.text(state.title));
  const titleMax = Math.max(8, Math.min(28, Math.floor(width / 3)));
  const title = truncateToWidth(rawTitle, titleMax, "…");
  const stats: string[] = [];
  if (liveWorkers.length > 0) stats.push(`${working}/${liveWorkers.length} working`);
  stats.push(`${state.posts.length} ${state.posts.length === 1 ? "post" : "posts"}`);
  if (turns > 0) stats.push(`${turns}t`);
  const tok = formatTokens(totalTokens);
  if (tok) stats.push(tok);
  const usd = formatCost(cost);
  if (usd) stats.push(usd);
  const elapsed = formatElapsed(startedAt, now);
  if (elapsed) stats.push(elapsed);
  const statusPart = state.completed ? `${theme.fg("muted", " · ")}${theme.fg("mdLink", "completed")}` : "";
  const line = `${theme.fg("accent", `Swarm · ${title}`)}${statusPart}${theme.fg("muted", ` · ${stats.join(" · ")}`)}`;
  return truncateToWidth(line, width, "…");
}

function formatWorkerLine(
  member: Member,
  live: Readonly<SwarmLiveTelemetry> | undefined,
  theme: Theme,
  mask: Mask,
  width: number,
  now: number,
): string {
  const icon = theme.fg(statusColors[member.status], statusIcons[member.status]);
  const name = theme.fg("text", plain(mask.text(member.name)));
  const metrics: string[] = [];
  if (live) {
    if (live.turns > 0) metrics.push(`${live.turns}t`);
    const tok = formatTokens(live.usage.totalTokens);
    if (tok) metrics.push(tok);
    const usd = formatCost(live.usage.cost);
    if (usd) metrics.push(usd);
    const elapsed = formatElapsed(live.startedAt, now);
    if (elapsed) metrics.push(elapsed);
  }
  const metricText = metrics.length > 0 ? `  ${theme.fg("muted", metrics.join(" "))}` : "";
  const activity = liveActivity(member, live, now);
  const detailRaw = activity ?? member.error ?? member.status;
  const detailTone = !activity && member.error ? "error" : "muted";
  const detail = theme.fg(detailTone, plain(mask.text(detailRaw)));
  const line = `  ${icon} ${name}${metricText}  ${detail}`;
  return truncateToWidth(line, width, "…");
}

export function createSwarmWidget(options: SwarmWidgetOptions): Component & { dispose(): void } {
  const { getSwarm, getMask, onOpen, tui, theme } = options;
  let rowTargets: (WidgetTarget | undefined)[] = [];
  let watchedSwarm: Swarm | undefined;
  let unwatch: (() => void) | undefined;
  let disposed = false;

  const syncWatch = (swarm: Swarm | undefined) => {
    if (swarm === watchedSwarm) return;
    unwatch?.();
    unwatch = undefined;
    watchedSwarm = swarm;
    if (swarm && !disposed) {
      unwatch = swarm.watch(() => {
        if (!disposed) tui.requestRender();
      });
    }
  };

  syncWatch(getSwarm());
  const timer = setInterval(() => {
    if (disposed) return;
    const swarm = getSwarm();
    syncWatch(swarm);
    if (!swarm) return;
    try {
      if (!swarm.board.snapshot().completed) tui.requestRender();
    } catch {
      // Ignore transient snapshot errors while closing.
    }
  }, 1000);
  timer.unref();

  return {
    dispose() {
      disposed = true;
      clearInterval(timer);
      unwatch?.();
      unwatch = undefined;
      watchedSwarm = undefined;
      rowTargets = [];
    },
    invalidate() {},
    render(width) {
      const safeWidth = Math.max(1, width);
      const swarm = getSwarm();
      syncWatch(swarm);
      if (!swarm) {
        rowTargets = [];
        return [];
      }
      let state: State;
      try {
        state = swarm.board.snapshot();
      } catch {
        rowTargets = [];
        return [];
      }
      const mask = getMask();
      const now = Date.now();
      const telemetry = swarm.telemetrySnapshot();
      const workers = state.members.filter((m) => m.name !== "coordinator");
      const visible = selectWidgetWorkers(state.members, telemetry, MAX_WIDGET_WORKERS);
      const lines: string[] = [formatSwarmHeader(state, swarm.startedAt, telemetry, theme, mask, safeWidth, now)];
      const targets: (WidgetTarget | undefined)[] = [{}];
      for (const member of visible) {
        lines.push(formatWorkerLine(member, telemetry.get(member.name), theme, mask, safeWidth, now));
        targets.push({ memberName: member.name });
      }
      if (workers.length > visible.length) {
        lines.push(truncateToWidth(theme.fg("muted", `  +${workers.length - visible.length} more`), safeWidth, "…"));
        targets.push({});
      }
      rowTargets = targets;
      return lines;
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      // Path B: ignore press so drag-to-copy keeps working; open board/trace on same-cell left click.
      if (event.type !== "click" || event.button !== "left") return undefined;
      if (event.y < 0 || event.y >= rowTargets.length) return undefined;
      const target = rowTargets[event.y];
      if (!target) return undefined;
      onOpen(target.memberName);
      return { handled: true };
    },
  };
}
