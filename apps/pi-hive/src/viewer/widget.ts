import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import type { RunMode, RunSnapshot } from "../runtime/run-observer.ts";
import type { LiveRunRegistry } from "./registry.ts";
import {
  formatCost,
  formatElapsed,
  formatRunTitle,
  formatTokens,
  type OrderedWorker,
  orderWorkers,
  plainText,
  runModeLabel,
  runStatusColors,
  totalUsage,
  workerElapsed,
  workerStatusColors,
  workerStatusIcons,
} from "./screen.ts";

interface RowTarget {
  runId: string;
  workerId?: string;
}

const MAX_WIDGET_WORKERS = 4;
const MAX_PARTIAL_CARD_WORKERS = 6;
const MAX_COMPLETED_CARD_WORKERS = 4;
const FALLBACK_PREVIEW_LINES = 10;

function selectWidgetWorkers(ordered: readonly OrderedWorker[], limit: number): readonly OrderedWorker[] {
  if (ordered.length <= limit) return ordered;
  const picked = new Set<string>();
  for (const entry of ordered) {
    if (entry.worker.state === "working" && picked.size < limit) picked.add(entry.worker.id);
  }
  if (picked.size < limit) {
    const byRecent = [...ordered]
      .filter((entry) => !picked.has(entry.worker.id))
      .sort((a, b) => b.worker.updatedAt - a.worker.updatedAt);
    for (const entry of byRecent) {
      if (picked.size >= limit) break;
      picked.add(entry.worker.id);
    }
  }
  return ordered.filter((entry) => picked.has(entry.worker.id));
}

function isSubstantiveRole(role: string, label: string): boolean {
  return /(?:implementer|worker|verifier|reviewer|challenger|auditor|test_writer|improvement)/i.test(
    `${role} ${label}`,
  );
}

function selectCompletedWorkers(ordered: readonly OrderedWorker[], limit: number): readonly OrderedWorker[] {
  if (ordered.length <= limit) return ordered;
  const parentIds = new Set(ordered.map((entry) => entry.worker.parentId).filter(Boolean));
  const score = (entry: OrderedWorker): number => {
    const { worker, depth } = entry;
    if (worker.state === "failed" || worker.state === "killed") return 4;
    if (worker.state === "working") return 3;
    const isLeaf = !parentIds.has(worker.id);
    if (worker.turns > 0 && (isSubstantiveRole(worker.role, worker.label) || depth > 0 || isLeaf)) return 2;
    if (worker.turns > 0) return 1;
    return 0;
  };
  const ranked = [...ordered].sort((a, b) => score(b) - score(a) || b.worker.updatedAt - a.worker.updatedAt);
  const picked = new Set(ranked.slice(0, limit).map((entry) => entry.worker.id));
  return ordered.filter((entry) => picked.has(entry.worker.id));
}

function formatRunHeader(run: RunSnapshot, theme: Theme, mask: Mask, width: number, now = Date.now()): string {
  const { turns, totalTokens, cacheWrite, cost, working } = totalUsage(run.workers);
  const title = plainText(mask.text(formatRunTitle(run.mode, run.route)));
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
  if (cw && width >= 72) stats.push(`cw ${cw}`);
  const usd = formatCost(cost);
  if (usd) stats.push(usd);
  stats.push(formatElapsed(run.startedAt, run.finishedAt, now));
  const statusPart =
    run.status === "running" ? "" : `${theme.fg("muted", " · ")}${theme.fg(runStatusColors[run.status], run.status)}`;
  const line = `${theme.fg("accent", title)}${statusPart}${theme.fg("muted", ` · ${stats.join(" · ")}`)}`;
  return truncateToWidth(line, width, "…");
}

function formatWorkerRow(entry: OrderedWorker, theme: Theme, mask: Mask, width: number, now = Date.now()): string {
  const { worker, depth } = entry;
  const indent = "  ".repeat(Math.min(depth, 3));
  const label = plainText(mask.text(worker.label));
  const icon = theme.fg(workerStatusColors[worker.state], workerStatusIcons[worker.state]);
  const detailRaw =
    worker.liveTool ?? worker.activity ?? worker.error ?? (worker.state === "working" ? "thinking" : worker.state);
  const detail = plainText(mask.text(detailRaw));
  const detailTone = worker.error && !worker.activity && !worker.liveTool ? "error" : "muted";
  const metrics: string[] = [];
  if (worker.turns > 0) metrics.push(`${worker.turns}t`);
  const tok = formatTokens(worker.usage.totalTokens);
  if (tok) metrics.push(tok);
  const usd = formatCost(worker.usage.cost);
  if (usd) metrics.push(usd);
  metrics.push(workerElapsed(worker, now));
  const metricText = metrics.length > 0 ? `  ${theme.fg("muted", metrics.join(" "))}` : "";
  const line = `  ${indent}${icon} ${theme.fg("text", label)}${metricText}  ${theme.fg(detailTone, detail)}`;
  return truncateToWidth(line, width, "…");
}

export function createLiveRunWidget(
  registry: LiveRunRegistry,
  runId: string,
  mask: Mask,
  onOpen: (runId: string, workerId?: string) => void,
): (tui: TUI, theme: Theme) => Component & { dispose(): void } {
  return (tui, theme) => {
    let rowTargets: (RowTarget | undefined)[] = [];
    const unwatch = registry.watch(() => tui.requestRender());
    const timer = setInterval(() => {
      if (registry.get(runId)?.status === "running") tui.requestRender();
      else clearInterval(timer);
    }, 1000);
    timer.unref();

    return {
      dispose() {
        clearInterval(timer);
        unwatch();
      },
      invalidate() {},
      render(width) {
        const safeWidth = Math.max(1, width);
        const run = registry.get(runId);
        if (!run) {
          rowTargets = [];
          return [];
        }
        const now = Date.now();
        const ordered = orderWorkers(run.workers);
        const visible = selectWidgetWorkers(ordered, MAX_WIDGET_WORKERS);
        const lines: string[] = [formatRunHeader(run, theme, mask, safeWidth, now)];
        const targets: (RowTarget | undefined)[] = [{ runId: run.id }];
        for (const entry of visible) {
          lines.push(formatWorkerRow(entry, theme, mask, safeWidth, now));
          targets.push({ runId: run.id, workerId: entry.worker.id });
        }
        if (ordered.length > visible.length) {
          lines.push(truncateToWidth(theme.fg("muted", `  +${ordered.length - visible.length} more`), safeWidth, "…"));
          targets.push({ runId: run.id });
        }
        rowTargets = targets;
        return lines;
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        // Path B: ignore press so drag-to-copy keeps working; open viewer on same-cell left click.
        if (event.type !== "click" || event.button !== "left") return undefined;
        const target = rowTargets[event.y];
        if (!target) return undefined;
        onOpen(target.runId, target.workerId);
        return { handled: true };
      },
    };
  };
}

export interface RunToolRendererOptions {
  registry: LiveRunRegistry;
  mode: RunMode;
  getContext: () => ExtensionContext | undefined;
  getMask: () => Mask;
  onOpen: (runId: string, workerId?: string) => void;
}

function textFromContent(content: readonly { type: string; text?: string }[]): string {
  return content
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim();
}

export function createRunToolRenderers(
  options: RunToolRendererOptions,
): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  const { registry, mode, getContext, getMask, onOpen } = options;

  const resolveRun = (toolCallId: string, details: unknown, mask: Mask): RunSnapshot | undefined => {
    const live = registry.getByToolCall(toolCallId);
    if (live) return live;
    if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
    const record = details as { hiveRunId?: unknown; hiveRun?: unknown };
    if (typeof record.hiveRunId === "string") {
      const byId = registry.get(record.hiveRunId);
      if (byId && byId.toolCallId === toolCallId) return byId;
    }
    const hiveRun = record.hiveRun;
    if (
      !hiveRun ||
      typeof hiveRun !== "object" ||
      Array.isArray(hiveRun) ||
      (hiveRun as { toolCallId?: unknown }).toolCallId !== toolCallId
    ) {
      return undefined;
    }
    const ctx = getContext();
    if (!ctx) return undefined;
    return registry.hydrateSummary(hiveRun, ctx, mask, { silent: true });
  };

  return {
    renderCall(args, theme, context) {
      const input = (args ?? {}) as Record<string, unknown>;
      return {
        invalidate() {},
        render(width) {
          const mask = getMask();
          const safeWidth = Math.max(1, width);
          const run = registry.getByToolCall(context.toolCallId);
          const route = run?.route ?? (typeof input.route === "string" ? input.route : undefined);
          const title = theme.fg("toolTitle", theme.bold(runModeLabel(mode)));
          const showRoute = route !== undefined && route.trim() !== "" && route.trim().toLowerCase() !== mode;
          const header = showRoute ? `${title} ${theme.fg("accent", plainText(mask.text(route)))}` : title;
          const lines = [truncateToWidth(header, safeWidth, "…")];
          const task = run?.task ?? (typeof input.task === "string" ? input.task : undefined);
          if (context.expanded && task?.trim()) {
            lines.push(
              truncateToWidth(theme.fg("muted", plainText(mask.text(task)).replace(/\s+/g, " ")), safeWidth, "…"),
            );
          }
          return lines;
        },
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
          if (event.type !== "click" || event.button !== "left") return undefined;
          const run = registry.getByToolCall(context.toolCallId);
          if (!run) return undefined;
          onOpen(run.id);
          return { handled: true };
        },
      };
    },

    renderResult(result, renderOptions, theme, context) {
      const rawText = textFromContent(result.content);
      let rowTargets: (RowTarget | undefined)[] = [];

      return {
        invalidate() {},
        render(width) {
          const mask = getMask();
          const safeWidth = Math.max(1, width);
          const now = Date.now();
          const run = resolveRun(context.toolCallId, result.details, mask);
          const lines: string[] = [];
          const targets: (RowTarget | undefined)[] = [];

          if (run) {
            lines.push(formatRunHeader(run, theme, mask, safeWidth, now));
            targets.push({ runId: run.id });
            const ordered = orderWorkers(run.workers);
            const limit = renderOptions.expanded
              ? ordered.length
              : renderOptions.isPartial
                ? MAX_PARTIAL_CARD_WORKERS
                : MAX_COMPLETED_CARD_WORKERS;
            const visible = renderOptions.isPartial
              ? selectWidgetWorkers(ordered, limit)
              : selectCompletedWorkers(ordered, limit);
            for (const entry of visible) {
              lines.push(formatWorkerRow(entry, theme, mask, safeWidth, now));
              targets.push({ runId: run.id, workerId: entry.worker.id });
            }
            if (ordered.length > visible.length) {
              lines.push(
                truncateToWidth(theme.fg("muted", `  +${ordered.length - visible.length} more`), safeWidth, "…"),
              );
              targets.push({ runId: run.id });
            }
          }

          if (renderOptions.isPartial) {
            if (!run && rawText) {
              for (const rawLine of mask.text(rawText).split("\n")) {
                lines.push(truncateToWidth(theme.fg("muted", plainText(rawLine)), safeWidth, "…"));
                targets.push(undefined);
              }
            }
            rowTargets = targets;
            return lines;
          }

          if (rawText) {
            if (lines.length > 0) {
              lines.push("");
              targets.push(undefined);
            }
            const bodyLines = mask.text(rawText).split("\n");
            const shown = renderOptions.expanded ? bodyLines : bodyLines.slice(0, FALLBACK_PREVIEW_LINES);
            const remaining = bodyLines.length - shown.length;
            const tone = context.isError ? "error" : "toolOutput";
            for (const rawLine of shown) {
              lines.push(truncateToWidth(theme.fg(tone, plainText(rawLine)), safeWidth, "…"));
              targets.push(undefined);
            }
            if (remaining > 0) {
              const more = `${theme.fg("muted", `... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
              lines.push(truncateToWidth(more, safeWidth, "…"));
              targets.push(undefined);
            }
          }

          rowTargets = targets;
          return lines;
        },
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
          // Path B: clicks on header/worker rows open the viewer; report body returns undefined
          // so ToolExecutionComponent's MouseRegion preserves native click-to-expand/collapse.
          if (event.type !== "click" || event.button !== "left") return undefined;
          const target = rowTargets[event.y];
          if (!target) return undefined;
          onOpen(target.runId, target.workerId);
          return { handled: true };
        },
      };
    },
  };
}
