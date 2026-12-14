import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import { type ModelLevels, modelKey, workerThinking } from "../runtime/model.ts";
import { bounded } from "../runtime/values.ts";
import { Board, killWorkers, live, type Member, roster } from "./board.ts";
import type { Post, Posts } from "./feed.ts";
import { History } from "./history.ts";
import { restore, type Swarm } from "./runtime.ts";
import { type BoardCursor, type BoardFrame, type Pane, renderScreen } from "./screen.ts";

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
) {
  // An open view may outlive the last worker or the entire run.
  const board = new Board(id);
  try {
    return await renderBoard(ctx, board, mask, swarm, channel, levels);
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
  await ctx.ui.custom<void>(
    (tui, theme, _keys, done) => {
      const cursor: BoardCursor = {
        pane: "posts",
        worker: 0,
        post: 0,
        follow: true,
        zoom: false,
        message: true,
        expanded: new Set(),
        expandSteps: false,
        scroll: 0,
      };
      const history = new History(join(pointer.node, "swarm", board.id, "sessions"), mask);
      const unwatch = swarm?.watch(() => tui.requestRender());
      const index = boardIndex(channel);
      const modelName = (m: Member) => modelLabel(ctx, pointer.node, pointer.actor, m, levels);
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
      const snapshot = (): BoardFrame => {
        const state = board.snapshot();
        const { posts, lastPosts } = index(state.posts, state.members.length, cursor.filter);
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
        return { state, posts, current, target, canOpen, canKill, lastPosts, channel, modelName };
      };
      const handle = (key: string) => {
        const frame = snapshot();
        const { state, posts, current, target, canOpen, canKill } = frame;
        cursor.notice = undefined;
        if (cursor.confirm) {
          const name = cursor.confirm;
          cursor.confirm = undefined;
          if (key === "y" || key === "Y") {
            try {
              board.change((s) => {
                const actor = live(s, pointer.actor);
                if (actor.node !== pointer.node || s.project !== ctx.cwd) throw new Error("Session changed.");
                killWorkers(s, actor, name);
              });
              swarm?.stopLocal([name]);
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
        if (matchesKey(key, Key.alt("x"))) return done();
        if (matchesKey(key, Key.escape)) {
          if (cursor.trace) cursor.trace = undefined;
          else if (cursor.zoom) cursor.zoom = false;
          else if (cursor.pane === "message") cursor.pane = "posts";
          else if (cursor.filter) filterBy(frame);
          else return done();
          cursor.scroll = 0;
          return;
        }
        if (cursor.trace) {
          if (matchesKey(key, Key.ctrl("o")) || matchesKey(key, Key.enter)) {
            cursor.expandSteps = !cursor.expandSteps;
            cursor.scroll = 0;
          } else cursor.scroll = move(key, cursor.scroll, Number.MAX_SAFE_INTEGER, page);
          return;
        }
        if (matchesKey(key, Key.tab) || matchesKey(key, Key.shift("tab"))) {
          switchPane(cursor, frame, matchesKey(key, Key.shift("tab")));
        } else if (key === "z") cursor.zoom = !cursor.zoom;
        else if (key === "f") cursor.follow = !cursor.follow;
        else if (key === "p" && (target || cursor.filter)) filterBy(frame, cursor.filter ? undefined : target?.name);
        else if (key === "o" && canOpen && target) {
          cursor.trace = target.name;
          cursor.expandSteps = false;
          cursor.scroll = 0;
        } else if (matchesKey(key, Key.enter)) {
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
      return {
        dispose: unwatch,
        invalidate() {},
        handleInput(key) {
          handle(key);
          tui.requestRender();
        },
        render(width) {
          const screen = renderScreen(snapshot(), cursor, history, mask, theme, width, Math.max(1, tui.terminal.rows));
          page = screen.page;
          cursor.scroll = screen.scroll;
          return screen.lines;
        },
      };
    },
    { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } },
  );
}
