import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  type OverlayHandle,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import { type ModelLevels, modelKey, workerThinking } from "../runtime/model.ts";
import { bounded } from "../runtime/values.ts";
import { Board, killWorkers, live, type Member, roster } from "./board.ts";
import type { Post, Posts } from "./feed.ts";
import { History } from "./history.ts";
import { cleanupIsolatedClones, restore, type Swarm } from "./runtime.ts";
import { type BoardCursor, type BoardFrame, type Pane, type RenderedBoardScreen, renderScreen } from "./screen.ts";

function modelLabel(ctx: ExtensionContext, local: string, actor: string, member: Member, levels?: ModelLevels) {
  const split = member.model.indexOf("/");
  const model =
    ctx.model && modelKey(ctx.model) === member.model
      ? ctx.model
      : ctx.modelRegistry.find?.(member.model.slice(0, split), member.model.slice(split + 1));
  if (!model?.name) return member.model;
  const requested = member.thinkingLevel ?? (member.node === local ? ctx.thinkingLevel : undefined);
  const level =
    member.node === local && member.name !== actor
      ? workerThinking(ctx, model, levels, member.thinkingLevel)
      : requested
        ? clampThinkingLevel(model, requested)
        : "off";
  return level === "off" ? model.name : `${model.name} (${level[0].toUpperCase()}${level.slice(1)})`;
}

// Keep offsets and timestamps, never post bodies, across immutable snapshots.
function boardIndex(channel?: string) {
  const lastPosts = new Map<string, Pick<Post, "time" | "seq">>();
  let head = 0;
  let indexed = 0;
  let byMember: string | undefined;
  const matches: number[] = [];
  return (feed: Posts, members: number, filter?: string) => {
    const seen = new Set<string>();
    for (let i = feed.length - 1; i >= head && seen.size < members; i--) {
      const post = feed.at(i);
      if (post && !seen.has(post.agent)) {
        lastPosts.set(post.agent, { seq: post.seq, time: post.time });
        seen.add(post.agent);
      }
    }
    head = feed.length;
    if (!channel && !filter) return { posts: feed, lastPosts, position: (seq: number) => seq - 1 };
    if (byMember !== filter) {
      byMember = filter;
      indexed = matches.length = 0;
    }
    for (; indexed < feed.length; indexed++) {
      const item = feed.at(indexed);
      if (
        item &&
        (!channel || item.channel === channel) &&
        (!filter || item.agent === filter || item.mentions.includes(filter))
      )
        matches.push(indexed);
    }
    const posts = {
      length: matches.length,
      at: (index: number) => (index >= 0 && index < matches.length ? feed.at(matches[index]) : undefined),
    };
    return { posts, lastPosts, position: (seq: number) => matches.indexOf(seq - 1) };
  };
}

function move(key: string, index: number, total: number, page: number) {
  if (matchesKey(key, Key.home) || matchesKey(key, Key.ctrl("home"))) return 0;
  if (matchesKey(key, Key.end) || matchesKey(key, Key.ctrl("end"))) return Math.max(0, total - 1);
  let delta = 0;
  if (matchesKey(key, Key.up) || key === "[") delta = -1;
  if (matchesKey(key, Key.down) || key === "]") delta = 1;
  if (matchesKey(key, Key.pageUp)) delta = -page;
  if (matchesKey(key, Key.pageDown)) delta = page;
  return Math.max(0, Math.min(total - 1, index + delta));
}

function switchPane(cursor: BoardCursor, frame: BoardFrame, reverse: boolean) {
  const panes: Pane[] = ["roster", "posts"];
  if (frame.current && cursor.message && !cursor.expanded.has(frame.current.seq)) panes.push("message");
  cursor.pane = panes[(panes.indexOf(cursor.pane) + (reverse ? -1 : 1) + panes.length) % panes.length];
  cursor.scroll = 0;
}

export async function showBoard(
  ctx: ExtensionContext,
  id: string,
  mask: Mask,
  swarm?: Swarm,
  channel?: string,
  levels?: ModelLevels,
  initialTrace?: string,
) {
  // An open view may outlive the last worker or the entire run.
  const board = new Board(id);
  try {
    return await renderBoard(ctx, board, mask, swarm, channel, levels, initialTrace);
  } finally {
    board.close();
  }
}

async function renderBoard(
  ctx: ExtensionContext,
  board: Board,
  mask: Mask,
  swarm?: Swarm,
  channel?: string,
  levels?: ModelLevels,
  initialTrace?: string,
) {
  const pointer = swarm?.pointer ?? restore(ctx);
  const initial = board.snapshot();
  if (
    !pointer ||
    pointer.id !== board.id ||
    initial.project !== ctx.cwd ||
    !initial.members.some((m) => m.node === pointer.node && m.name === pointer.actor)
  )
    throw new Error("Board does not belong to this session.");
  if (channel && !initial.channels.some((ch) => ch.name === channel)) throw new Error("Unknown channel.");
  if (!ctx.hasUI || ctx.mode !== "tui") {
    const recent: Post[] = [];
    for (let i = initial.posts.length - 1; i >= 0 && recent.length < 20; i--) {
      const item = initial.posts.at(i);
      if (item && (!channel || item.channel === channel)) recent.push(item);
    }
    return bounded(
      mask.text(
        JSON.stringify(
          {
            id: board.id,
            title: initial.title,
            members: roster(initial),
            posts: recent.reverse(),
          },
          null,
          2,
        ),
      ),
    );
  }
  let handle: OverlayHandle | undefined;
  await ctx.ui.custom<void>(
    (tui, theme, _keys, done) => {
      const initialIndex = initialTrace ? initial.members.findIndex((m) => m.name === initialTrace) : -1;
      const initialMember = initialIndex >= 0 ? initial.members[initialIndex] : undefined;
      const initialCanTrace =
        initialMember !== undefined && initialMember.node === pointer.node && initialMember.name !== pointer.actor;
      const parsedCreated = initial.createdAt ? Date.parse(initial.createdAt) : Number.NaN;
      const fallbackStartedAt = Number.isFinite(parsedCreated)
        ? parsedCreated
        : initial.posts.length > 0
          ? Date.parse(initial.posts.at(0)?.time ?? "")
          : undefined;
      const cursor: BoardCursor = {
        pane: initialIndex >= 0 ? "roster" : "posts",
        worker: Math.max(0, initialIndex),
        post: 0,
        follow: true,
        zoom: false,
        overview: false,
        message: true,
        expanded: new Set(),
        trace: initialCanTrace ? initialMember.name : undefined,
        expandSteps: false,
        expandedSteps: new Set(),
        traceFollow: true,
        scroll: 0,
      };
      const history = new History(join(pointer.node, "swarm", board.id, "sessions"), mask, pointer.node);
      let cleaned = false;
      let closed = false;
      const unwatch = swarm?.watch(() => {
        if (!cleaned) tui.requestRender();
      });
      const timer = setInterval(() => {
        if (!cleaned) tui.requestRender();
      }, 1000);
      timer.unref();
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(timer);
        unwatch?.();
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        done();
      };
      const index = boardIndex(channel);
      const modelName = (m: Member) => modelLabel(ctx, pointer.node, pointer.actor, m, levels);
      let lastScreen: RenderedBoardScreen | undefined;
      let pressedRoster: { name: string; wasSelected: boolean } | undefined;
      let pressedPost: { seq: number; wasSelected: boolean } | undefined;
      let page = 1;
      let lastSeq: number | undefined;
      const filterBy = (frame: BoardFrame, name?: string) => {
        const { state, current } = frame;
        const filtered = index(state.posts, state.members.length, name);
        // Keep a manually selected post anchored by sequence, not its old row number.
        const position = current ? filtered.position(current.seq) : -1;
        cursor.filter = name;
        cursor.post = Math.max(0, position);
        if (position < 0) cursor.follow = true;
        cursor.pane = "posts";
        cursor.scroll = 0;
      };
      const openTrace = (name: string) => {
        cursor.trace = name;
        cursor.expandSteps = false;
        cursor.expandedSteps?.clear();
        cursor.traceFollow = true;
        cursor.scroll = 0;
      };
      const snapshot = (): BoardFrame => {
        const state = board.snapshot();
        const { posts, lastPosts } = index(state.posts, state.members.length, cursor.filter);
        cursor.worker = Math.max(0, Math.min(state.members.length - 1, cursor.worker));
        cursor.post = Math.max(0, Math.min(posts.length - 1, cursor.follow ? posts.length - 1 : cursor.post));
        const current = posts.at(cursor.post);
        if (current?.seq !== lastSeq && !cursor.trace) cursor.scroll = 0;
        lastSeq = current?.seq;
        const target =
          cursor.pane === "roster" && !cursor.trace
            ? state.members[cursor.worker]
            : state.members.find((m) => m.name === (cursor.trace ?? current?.agent));
        const canOpen = !!target && target.node === pointer.node && target.name !== pointer.actor;
        const canKill =
          !!target &&
          (cursor.pane === "roster" || !!cursor.trace) &&
          target.name !== pointer.actor &&
          target.name !== "coordinator" &&
          target.status !== "killed" &&
          (pointer.actor === "coordinator" || target.owner === pointer.actor);
        return {
          state,
          boardId: board.id,
          startedAt: swarm?.startedAt ?? (Number.isFinite(fallbackStartedAt) ? fallbackStartedAt : undefined),
          posts,
          current,
          target,
          canOpen,
          canKill,
          lastPosts,
          channel,
          modelName,
          telemetry: swarm?.telemetrySnapshot(),
        };
      };
      const handleKey = (key: string) => {
        const frame = snapshot();
        const { state, posts, current, target, canOpen, canKill } = frame;
        cursor.notice = undefined;
        if (cursor.confirm) {
          const name = cursor.confirm;
          cursor.confirm = undefined;
          if (key === "y" || key === "Y") {
            try {
              const killed = board.change((s) => {
                const actor = live(s, pointer.actor);
                if (actor.node !== pointer.node || s.project !== ctx.cwd) throw new Error("Session changed.");
                return killWorkers(s, actor, name).map(({ name: workerName, isolated, cwd, baseCommit }) => ({
                  name: workerName,
                  isolated,
                  cwd,
                  baseCommit,
                }));
              });
              const cleanupKill = swarm
                ? swarm.finalizeKilled(killed)
                : cleanupIsolatedClones(pointer.node, board.id, killed);
              void cleanupKill
                .then((warnings) => {
                  const warning = warnings.get(name);
                  if (warning && !cleaned) {
                    cursor.notice = warning;
                    tui.requestRender();
                  }
                })
                .catch(() => {});
            } catch (error) {
              cursor.notice = error instanceof Error ? error.message : "Cannot stop worker.";
            }
          }
          return;
        }
        if (key === "K" || matchesKey(key, Key.shift("k"))) {
          if (canKill) cursor.confirm = target?.name;
          return;
        }
        if (matchesKey(key, Key.alt("x")) || matchesKey(key, Key.alt("w"))) return close();
        if (matchesKey(key, Key.escape)) {
          if (cursor.trace) cursor.trace = undefined;
          else if (cursor.overview) cursor.overview = false;
          else if (cursor.zoom) cursor.zoom = false;
          else if (cursor.pane === "message") cursor.pane = "posts";
          else if (cursor.filter) filterBy(frame);
          else return close();
          cursor.scroll = 0;
          return;
        }
        if (cursor.trace) {
          if (matchesKey(key, Key.ctrl("o")) || matchesKey(key, Key.enter)) {
            cursor.expandSteps = !cursor.expandSteps;
            cursor.expandedSteps?.clear();
            cursor.scroll = 0;
          } else if (key === "f") {
            cursor.traceFollow = !cursor.traceFollow;
          } else {
            const max = lastScreen?.maxScroll ?? Number.MAX_SAFE_INTEGER;
            const next = move(key, cursor.scroll, max + 1, page);
            if (next < cursor.scroll) cursor.traceFollow = false;
            else if (next >= max) cursor.traceFollow = true;
            cursor.scroll = next;
          }
          return;
        }
        if (key === "v") {
          cursor.overview = !cursor.overview;
          cursor.scroll = 0;
          return;
        }
        if (cursor.overview) {
          const max = lastScreen?.maxScroll ?? Number.MAX_SAFE_INTEGER;
          cursor.scroll = move(key, cursor.scroll, max + 1, page);
          return;
        }
        if (matchesKey(key, Key.tab) || matchesKey(key, Key.shift("tab"))) {
          switchPane(cursor, frame, matchesKey(key, Key.shift("tab")));
        } else if (key === "z") cursor.zoom = !cursor.zoom;
        else if (key === "f") cursor.follow = !cursor.follow;
        else if (key === "p" && (target || cursor.filter)) filterBy(frame, cursor.filter ? undefined : target?.name);
        else if (key === "o" && canOpen && target) openTrace(target.name);
        else if (matchesKey(key, Key.enter)) {
          if (cursor.pane === "roster") cursor.details = cursor.details ? undefined : target?.name;
          else if (current) {
            if (cursor.expanded.delete(current.seq)) cursor.message = true;
            else cursor.message = !cursor.message;
            cursor.pane = "posts";
            cursor.zoom = false;
            cursor.scroll = 0;
          }
        } else if (matchesKey(key, Key.space) && cursor.pane === "posts" && current) {
          if (!cursor.expanded.delete(current.seq)) cursor.expanded.add(current.seq);
        } else if (key === "[" || key === "]" || cursor.pane === "posts") {
          if (cursor.pane === "roster") cursor.pane = "posts";
          const next = move(key, cursor.post, posts.length, page);
          if (next !== cursor.post) {
            cursor.post = next;
            cursor.follow = next === posts.length - 1;
            cursor.scroll = 0;
            if (cursor.pane === "message") {
              const seq = posts.at(next)?.seq;
              if (seq !== undefined) cursor.expanded.delete(seq);
            }
          }
        } else if (cursor.pane === "roster") {
          const next = move(key, cursor.worker, state.members.length, page);
          if (next !== cursor.worker) cursor.details = undefined;
          cursor.worker = next;
        } else cursor.scroll = move(key, cursor.scroll, Number.MAX_SAFE_INTEGER, page);
      };
      const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (handle && !handle.isFocused()) return undefined;
        const screen = lastScreen;
        if (!screen) return { handled: true };
        const frame = snapshot();
        if (event.type === "wheel" && event.wheelDelta) {
          const { rosterRange, postsRange, messageRange, traceRange, overviewRange } = screen.hitMap;
          const delta = event.wheelDelta < 0 ? -1 : 1;
          if (cursor.trace && traceRange) {
            const next = Math.max(0, Math.min(screen.maxScroll, screen.scroll + event.wheelDelta));
            cursor.scroll = next;
            if (event.wheelDelta < 0) cursor.traceFollow = false;
            else if (next >= screen.maxScroll) cursor.traceFollow = true;
            return { handled: true, render: true };
          }
          if (cursor.overview && overviewRange) {
            cursor.scroll = Math.max(0, Math.min(screen.maxScroll, screen.scroll + event.wheelDelta));
            return { handled: true, render: true };
          }
          if (rosterRange && event.y >= rosterRange.start && event.y < rosterRange.end && frame.state.members.length) {
            cursor.pane = "roster";
            const next = Math.max(0, Math.min(frame.state.members.length - 1, cursor.worker + delta));
            if (next !== cursor.worker) cursor.details = undefined;
            cursor.worker = next;
            return { handled: true, render: true };
          }
          if (postsRange && event.y >= postsRange.start && event.y < postsRange.end && frame.posts.length) {
            cursor.pane = "posts";
            const next = Math.max(0, Math.min(frame.posts.length - 1, cursor.post + delta));
            cursor.post = next;
            cursor.follow = next === frame.posts.length - 1;
            cursor.scroll = 0;
            return { handled: true, render: true };
          }
          if (messageRange && event.y >= messageRange.start && event.y < messageRange.end) {
            cursor.pane = "message";
            cursor.scroll = Math.max(0, Math.min(screen.maxScroll, screen.scroll + event.wheelDelta));
            return { handled: true, render: true };
          }
          return { handled: true };
        }
        if (event.button !== "left") return { handled: true };
        const hit = screen.hitMap.rows[event.y];
        if (event.type === "press") {
          pressedRoster = undefined;
          pressedPost = undefined;
          if (cursor.overview && !cursor.trace) {
            return { handled: true, focus: true };
          }
          if (hit?.kind === "roster") {
            const wasSelected = cursor.pane === "roster" && cursor.worker === hit.workerIndex;
            pressedRoster = { name: hit.memberName, wasSelected };
            cursor.pane = "roster";
            if (cursor.worker !== hit.workerIndex) cursor.details = undefined;
            cursor.worker = hit.workerIndex;
            return { handled: true, focus: true, render: true };
          }
          if (hit?.kind === "post") {
            const wasSelected = cursor.pane !== "roster" && cursor.post === hit.postIndex;
            pressedPost = { seq: hit.seq, wasSelected };
            cursor.pane = "posts";
            cursor.post = hit.postIndex;
            cursor.follow = hit.postIndex === frame.posts.length - 1;
            cursor.scroll = 0;
            return { handled: true, focus: true, render: true };
          }
          if (hit?.kind === "step") {
            return { handled: true, focus: true, render: true };
          }
          if (hit?.kind === "pane" && hit.pane !== "trace") {
            cursor.pane = hit.pane;
            return { handled: true, focus: true, render: true };
          }
          return { handled: true, focus: true };
        }
        if (event.type === "click") {
          const priorRoster = pressedRoster;
          const priorPost = pressedPost;
          pressedRoster = undefined;
          pressedPost = undefined;
          if (hit?.kind === "roster") {
            const member = frame.state.members[hit.workerIndex];
            if (cursor.overview && !cursor.trace) {
              cursor.worker = hit.workerIndex;
              if (member && member.node === pointer.node && member.name !== pointer.actor) {
                openTrace(member.name);
              } else if (member) {
                cursor.overview = false;
                cursor.pane = "roster";
                cursor.details = member.name;
              }
              return { handled: true, render: true };
            }
            if ((event.clickCount ?? 1) >= 2 || (priorRoster?.name === hit.memberName && priorRoster.wasSelected)) {
              if (member && member.node === pointer.node && member.name !== pointer.actor) {
                openTrace(member.name);
              } else if (member) {
                cursor.details = cursor.details === member.name ? undefined : member.name;
              }
            }
            return { handled: true, render: true };
          }
          if (hit?.kind === "post") {
            if (cursor.overview && !cursor.trace) {
              const filtered = index(frame.state.posts, frame.state.members.length, cursor.filter);
              const position = filtered.position(hit.seq);
              cursor.overview = false;
              cursor.pane = "posts";
              cursor.post = position >= 0 ? position : Math.max(0, Math.min(frame.posts.length - 1, hit.postIndex));
              cursor.follow = cursor.post === frame.posts.length - 1;
              cursor.scroll = 0;
              return { handled: true, render: true };
            }
            if ((event.clickCount ?? 1) >= 2 || (priorPost?.seq === hit.seq && priorPost.wasSelected)) {
              if (!cursor.expanded.delete(hit.seq)) cursor.expanded.add(hit.seq);
            }
            return { handled: true, render: true };
          }
          if (hit?.kind === "step") {
            if (!cursor.expandedSteps) cursor.expandedSteps = new Set();
            const expandedSteps = cursor.expandedSteps;
            cursor.traceFollow = false;
            if (cursor.expandSteps) {
              cursor.expandSteps = false;
              expandedSteps.clear();
              for (let i = 0; i < screen.totalSteps; i++) {
                if (i !== hit.stepIndex) expandedSteps.add(i);
              }
            } else if (!expandedSteps.delete(hit.stepIndex)) {
              expandedSteps.add(hit.stepIndex);
            }
            return { handled: true, render: true };
          }
          return { handled: true };
        }
        return undefined;
      };
      return {
        capturesViewportInput: true,
        dispose: cleanup,
        invalidate() {},
        handleInput(key) {
          handleKey(key);
          tui.requestRender();
        },
        handleMouse,
        render(width) {
          if (handle && !handle.isFocused()) return [];
          const screen = renderScreen(snapshot(), cursor, history, mask, theme, width, Math.max(1, tui.terminal.rows));
          lastScreen = screen;
          page = screen.page;
          cursor.scroll = screen.scroll;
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
