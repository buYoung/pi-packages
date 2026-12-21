import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  type OverlayHandle,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import { type ModelLevels, modelKey, workerThinking } from "../runtime/model.ts";
import type { RunMode, WorkerSnapshot } from "../runtime/run-observer.ts";
import { SessionHistory } from "../runtime/session-history.ts";
import { stateRoot } from "../runtime/values.ts";
import type { LiveRunRegistry } from "./registry.ts";
import { type RenderedScreen, renderRunScreen, type ViewerCursor } from "./screen.ts";

export interface ViewerOpenOptions {
  runId: string;
  workerId?: string;
  zoom?: boolean;
}

export interface ViewerController {
  readonly isOpen: boolean;
  open(ctx: ExtensionContext, options: ViewerOpenOptions, mask: Mask, levels?: ModelLevels): void;
  toggle(ctx: ExtensionContext, options: ViewerOpenOptions, mask: Mask, levels?: ModelLevels): void;
  close(): void;
}

function modelLabel(ctx: ExtensionContext, worker: WorkerSnapshot, levels?: ModelLevels): string {
  const split = worker.model.indexOf("/");
  if (split < 0) return worker.model;
  const model =
    ctx.model && modelKey(ctx.model) === worker.model
      ? ctx.model
      : ctx.modelRegistry?.find?.(worker.model.slice(0, split), worker.model.slice(split + 1));
  if (!model?.name) return worker.model;
  const level = worker.thinkingLevel
    ? clampThinkingLevel(model, worker.thinkingLevel)
    : workerThinking(ctx, model, levels);
  return level === "off" ? model.name : `${model.name} (${level[0].toUpperCase()}${level.slice(1)})`;
}

function moveIndex(key: string, current: number, total: number, page: number): number {
  if (total <= 0) return 0;
  if (matchesKey(key, Key.home) || matchesKey(key, Key.ctrl("home"))) return 0;
  if (matchesKey(key, Key.end) || matchesKey(key, Key.ctrl("end"))) return total - 1;
  let delta = 0;
  if (matchesKey(key, Key.up) || key === "[") delta = -1;
  if (matchesKey(key, Key.down) || key === "]") delta = 1;
  if (matchesKey(key, Key.pageUp)) delta = -page;
  if (matchesKey(key, Key.pageDown)) delta = page;
  return Math.max(0, Math.min(total - 1, current + delta));
}

function moveScroll(key: string, current: number, page: number): { next: number; follow?: boolean } {
  if (matchesKey(key, Key.home) || matchesKey(key, Key.ctrl("home"))) return { next: 0, follow: false };
  if (matchesKey(key, Key.end) || matchesKey(key, Key.ctrl("end")))
    return { next: Number.MAX_SAFE_INTEGER, follow: true };
  let delta = 0;
  if (matchesKey(key, Key.up)) delta = -1;
  if (matchesKey(key, Key.down)) delta = 1;
  if (matchesKey(key, Key.pageUp)) delta = -page;
  if (matchesKey(key, Key.pageDown)) delta = page;
  if (delta === 0) return { next: current };
  return { next: Math.max(0, current + delta), follow: delta < 0 ? false : undefined };
}

interface ActiveOverlay {
  readonly runId: string;
  retarget: (options: ViewerOpenOptions) => boolean;
  close: () => void;
}

interface PendingOpen {
  options: ViewerOpenOptions;
  cancelled: boolean;
}

export function createViewerController(registry: LiveRunRegistry): ViewerController {
  let active: ActiveOverlay | undefined;
  let pending: PendingOpen | undefined;

  const open = (ctx: ExtensionContext, options: ViewerOpenOptions, mask: Mask, levels?: ModelLevels) => {
    if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui?.custom || ctx.isProjectTrusted?.() === false) return;
    if (!registry.get(options.runId)) return;
    if (active) {
      if (active.retarget(options)) return;
      active = undefined;
    }
    if (pending) {
      pending.options = options;
      return;
    }
    const launch: PendingOpen = { options, cancelled: false };
    pending = launch;
    let attached: ActiveOverlay | undefined;
    void showRunViewerInternal(
      ctx,
      registry,
      options,
      mask,
      levels,
      (instance) => {
        if (pending === launch) pending = undefined;
        if (launch.cancelled) {
          instance.close();
          return;
        }
        attached = instance;
        active = instance;
        if (launch.options !== options) instance.retarget(launch.options);
      },
      (instance) => {
        if (active === instance) active = undefined;
      },
    )
      .catch(() => {})
      .finally(() => {
        if (pending === launch) pending = undefined;
        if (attached && active === attached) active = undefined;
      });
  };

  return {
    get isOpen() {
      return active !== undefined || pending !== undefined;
    },
    open,
    toggle(ctx, options, mask, levels) {
      if (active && active.runId === options.runId) {
        active.close();
        return;
      }
      if (pending && pending.options.runId === options.runId) {
        pending.cancelled = true;
        pending = undefined;
        return;
      }
      open(ctx, options, mask, levels);
    },
    close() {
      if (pending) {
        pending.cancelled = true;
        pending = undefined;
      }
      const current = active;
      active = undefined;
      current?.close();
    },
  };
}

export function showRunViewer(
  ctx: ExtensionContext,
  registry: LiveRunRegistry,
  options: ViewerOpenOptions,
  mask: Mask,
  levels?: ModelLevels,
): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui?.custom || ctx.isProjectTrusted?.() === false)
    return Promise.resolve();
  if (!registry.get(options.runId)) return Promise.resolve();
  return showRunViewerInternal(ctx, registry, options, mask, levels);
}

async function showRunViewerInternal(
  ctx: ExtensionContext,
  registry: LiveRunRegistry,
  initial: ViewerOpenOptions,
  mask: Mask,
  levels?: ModelLevels,
  onAttach?: (active: ActiveOverlay) => void,
  onDetach?: (active: ActiveOverlay) => void,
): Promise<void> {
  let handle: OverlayHandle | undefined;
  const sessionRoot = stateRoot(ctx);
  await ctx.ui.custom<void>(
    (tui: TUI, theme, _keys, done) => {
      let currentRunId = initial.runId;
      let closed = false;
      let cleaned = false;
      const unwatch = registry.watch(() => {
        if (!cleaned) tui.requestRender();
      });
      const timer = setInterval(() => {
        if (!cleaned && registry.get(currentRunId)?.status === "running") tui.requestRender();
      }, 1000);
      timer.unref();

      const cursor: ViewerCursor = {
        pane: initial.workerId ? "trajectory" : "roster",
        workerId: initial.workerId,
        zoom: initial.zoom ?? false,
        follow: true,
        expandSteps: false,
        expandedSteps: new Set(),
        rosterScroll: 0,
        trajectoryScroll: 0,
      };
      const readers = new Map<string, SessionHistory>();
      const readStepsFor = (mode: RunMode) => (worker: WorkerSnapshot) => {
        const key = `${mode}\0${worker.sessionDir}`;
        let reader = readers.get(key);
        if (!reader) {
          reader = new SessionHistory(worker.sessionDir, mask, join(sessionRoot, mode));
          readers.set(key, reader);
        }
        return reader.read({
          file: worker.sessionFile,
          cwd: worker.cwd,
          active: worker.state === "working",
          fork: worker.forked,
          requireForkMarker: true,
        });
      };
      const labelFor = (worker: WorkerSnapshot) => modelLabel(ctx, worker, levels);

      let lastScreen: RenderedScreen | undefined;
      let pressedRoster: { workerId: string; wasSelected: boolean } | undefined;

      const selectWorker = (workerId: string | undefined) => {
        if (workerId === cursor.workerId) return;
        cursor.workerId = workerId;
        cursor.trajectoryScroll = 0;
        cursor.follow = true;
        cursor.expandedSteps.clear();
      };

      const enterZoom = () => {
        cursor.zoom = true;
        cursor.pane = "trajectory";
        cursor.trajectoryScroll = 0;
        cursor.follow = true;
      };

      const switchRun = (delta: -1 | 1) => {
        const runs = registry.list();
        if (runs.length <= 1) return;
        const currentIndex = runs.findIndex((run) => run.id === currentRunId);
        if (currentIndex < 0) return;
        const nextIndex = Math.max(0, Math.min(runs.length - 1, currentIndex + delta));
        if (nextIndex === currentIndex) return;
        currentRunId = runs[nextIndex].id;
        cursor.workerId = undefined;
        cursor.rosterScroll = 0;
        cursor.trajectoryScroll = 0;
        cursor.expandedSteps.clear();
        cursor.follow = true;
      };

      const retarget = (next: ViewerOpenOptions): boolean => {
        if (closed || cleaned) return false;
        if (!registry.get(next.runId)) return true;
        const runChanged = next.runId !== currentRunId;
        currentRunId = next.runId;
        if (runChanged) {
          cursor.rosterScroll = 0;
          cursor.trajectoryScroll = 0;
          cursor.expandedSteps.clear();
          cursor.follow = true;
        }
        if (next.workerId !== undefined) {
          selectWorker(next.workerId);
          cursor.pane = "trajectory";
        } else if (runChanged) {
          cursor.workerId = undefined;
          cursor.pane = "roster";
        }
        if (next.zoom !== undefined) {
          if (next.zoom) enterZoom();
          else cursor.zoom = false;
        }
        tui.requestRender();
        return true;
      };

      const instance: ActiveOverlay = {
        get runId() {
          return currentRunId;
        },
        retarget,
        close() {
          close();
        },
      };

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(timer);
        unwatch();
        onDetach?.(instance);
      };

      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        done();
      };

      onAttach?.(instance);

      const handleInput = (key: string) => {
        if (matchesKey(key, Key.alt("x")) || matchesKey(key, Key.alt("w"))) {
          close();
          return;
        }
        if (matchesKey(key, Key.escape)) {
          if (cursor.zoom) {
            cursor.zoom = false;
            return;
          }
          close();
          return;
        }
        const screen = lastScreen;
        const zoomed = screen?.effectiveZoom ?? cursor.zoom;
        if (key === "<" || key === ">") {
          switchRun(key === "<" ? -1 : 1);
          return;
        }
        if (matchesKey(key, Key.ctrl("o"))) {
          cursor.expandSteps = !cursor.expandSteps;
          cursor.expandedSteps.clear();
          return;
        }
        if (key === "f") {
          cursor.follow = !cursor.follow;
          return;
        }
        if (key === "z") {
          if (cursor.zoom) cursor.zoom = false;
          else enterZoom();
          return;
        }
        if (matchesKey(key, Key.tab) || matchesKey(key, Key.shift("tab"))) {
          if (!zoomed) cursor.pane = cursor.pane === "roster" ? "trajectory" : "roster";
          return;
        }
        if (matchesKey(key, Key.enter)) {
          if (!zoomed && cursor.pane === "roster" && screen?.selectedWorkerId) {
            enterZoom();
          } else {
            cursor.expandSteps = !cursor.expandSteps;
            cursor.expandedSteps.clear();
          }
          return;
        }
        if (!screen) return;
        if (zoomed && (key === "[" || key === "]")) {
          if (screen.orderedIds.length > 0) {
            const delta = key === "[" ? -1 : 1;
            const next = Math.max(0, Math.min(screen.orderedIds.length - 1, screen.selectedIndex + delta));
            selectWorker(screen.orderedIds[next]);
          }
          return;
        }
        if (!zoomed && cursor.pane === "roster") {
          const next = moveIndex(key, Math.max(0, screen.selectedIndex), screen.orderedIds.length, screen.rosterPage);
          selectWorker(screen.orderedIds[next]);
          return;
        }
        const moved = moveScroll(key, screen.trajectoryScroll, screen.trajectoryPage);
        if (moved.follow !== undefined) cursor.follow = moved.follow;
        cursor.trajectoryScroll = moved.next;
      };

      const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (handle && !handle.isFocused()) return undefined;
        const screen = lastScreen;
        if (!screen) return { handled: true };
        const zoomed = screen.effectiveZoom;
        if (event.type === "wheel" && event.wheelDelta) {
          const { rosterRange } = screen.hitMap;
          const inRoster =
            !zoomed && rosterRange !== undefined && event.y >= rosterRange.start && event.y < rosterRange.end;
          if (inRoster && screen.orderedIds.length > 0) {
            const delta = event.wheelDelta < 0 ? -1 : 1;
            const next = Math.max(0, Math.min(screen.orderedIds.length - 1, screen.selectedIndex + delta));
            selectWorker(screen.orderedIds[next]);
            cursor.pane = "roster";
            return { handled: true, render: true };
          }
          const nextScroll = Math.max(
            0,
            Math.min(screen.maxTrajectoryScroll, screen.trajectoryScroll + event.wheelDelta),
          );
          cursor.trajectoryScroll = nextScroll;
          if (event.wheelDelta < 0) cursor.follow = false;
          else if (nextScroll >= screen.maxTrajectoryScroll) cursor.follow = true;
          return { handled: true, render: true };
        }
        if (event.button !== "left") return { handled: true };
        const hit = screen.hitMap.rows[event.y];
        if (event.type === "press") {
          pressedRoster = undefined;
          if (hit?.kind === "roster") {
            const wasSelected = cursor.workerId === hit.workerId || screen.selectedWorkerId === hit.workerId;
            pressedRoster = { workerId: hit.workerId, wasSelected };
            cursor.pane = "roster";
            selectWorker(hit.workerId);
            return { handled: true, focus: true, render: true };
          }
          if (hit?.kind === "step") {
            cursor.pane = "trajectory";
            return { handled: true, focus: true, render: true };
          }
          if (hit?.kind === "pane") {
            cursor.pane = hit.pane;
            return { handled: true, focus: true, render: true };
          }
          return { handled: true, focus: true };
        }
        if (event.type === "click") {
          const prior = pressedRoster;
          pressedRoster = undefined;
          if (hit?.kind === "roster") {
            if ((event.clickCount ?? 1) >= 2 || (prior?.workerId === hit.workerId && prior.wasSelected)) {
              enterZoom();
            }
            return { handled: true, render: true };
          }
          if (hit?.kind === "step") {
            cursor.follow = false;
            if (cursor.expandSteps) {
              cursor.expandSteps = false;
              cursor.expandedSteps.clear();
              for (let i = 0; i < screen.totalSteps; i++) {
                if (i !== hit.stepIndex) cursor.expandedSteps.add(i);
              }
            } else if (!cursor.expandedSteps.delete(hit.stepIndex)) {
              cursor.expandedSteps.add(hit.stepIndex);
            }
            return { handled: true, render: true };
          }
          return { handled: true };
        }
        return undefined;
      };

      return {
        capturesViewportInput: true,
        dispose() {
          cleanup();
        },
        invalidate() {},
        handleInput(key) {
          handleInput(key);
          tui.requestRender();
        },
        handleMouse,
        render(width) {
          // Yield visual space and hit-testing when a blocking Pi dialog takes focus underneath.
          if (handle && !handle.isFocused()) return [];
          const run = registry.get(currentRunId);
          if (!run) {
            close();
            return [];
          }
          const runs = registry.list();
          const runIndex = runs.findIndex((item) => item.id === run.id);
          const runPosition = runs.length > 1 && runIndex >= 0 ? { index: runIndex, total: runs.length } : undefined;
          const screen = renderRunScreen(
            run,
            cursor,
            readStepsFor(run.mode),
            labelFor,
            mask,
            theme,
            width,
            Math.max(1, tui.terminal.rows),
            Date.now(),
            runPosition,
          );
          lastScreen = screen;
          cursor.workerId = screen.selectedWorkerId;
          cursor.rosterScroll = screen.rosterScroll;
          cursor.trajectoryScroll = screen.trajectoryScroll;
          return screen.lines;
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { width: "100%", maxHeight: "100%" },
      onHandle: (overlayHandle) => {
        handle = overlayHandle;
      },
    },
  );
}
