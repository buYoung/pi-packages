import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import { address, type Member, type State } from "./board.ts";
import type { Post, Posts } from "./feed.ts";
import type { History } from "./history.ts";

function clean(value: string) {
  return stripTerminalSequences(value).replaceAll("\r", "");
}

type Part = string | [ThemeColor, string];
type Line = string | Part[];

const statusColors = {
  working: "success",
  waiting: "mdLink",
  stopped: "warning",
  killed: "error",
} as const satisfies Record<Member["status"], ThemeColor>;

function highlight(text: string, theme: Theme) {
  return text.replace(/(?<![\p{L}\p{N}_@])@#?[\w-]+|\[(?:done|blocked)\]/giu, (token, offset) => {
    if (token.startsWith("@")) return address(text.slice(offset)) ? theme.fg("accent", token) : token;
    return theme.fg(token.toLowerCase() === "[done]" ? "success" : "error", token);
  });
}

function plain(value: string) {
  return replaceControlCharacters(clean(value));
}

function renderLine(line: Line, theme: Theme, mask: Mask) {
  const parts = typeof line === "string" ? [line] : line;
  const raw = parts.map((part) => (typeof part === "string" ? part : part[1])).join("");
  const masked = mask.text(raw);
  // Mask the whole row before adding trusted theme escapes. A replacement can span several parts.
  if (!theme || masked !== raw) return plain(masked);
  return parts
    .map((part) => (typeof part === "string" ? highlight(plain(part), theme) : theme.fg(part[0], plain(part[1]))))
    .join("");
}

export type Pane = "roster" | "posts" | "message";

export interface BoardCursor {
  pane: Pane;
  worker: number;
  post: number;
  follow: boolean;
  zoom: boolean;
  message: boolean;
  details?: string;
  filter?: string;
  expanded: Set<number>;
  trace?: string;
  expandSteps: boolean;
  scroll: number;
  confirm?: string;
  notice?: string;
}

export interface BoardFrame {
  state: State;
  posts: Pick<Posts, "length" | "at">;
  current?: Post;
  target?: Member;
  canOpen: boolean;
  canKill: boolean;
  channel?: string;
  lastPosts: ReadonlyMap<string, Pick<Post, "seq" | "time">>;
  modelName: (member: Member) => string;
}

function clock(time: string, seconds = false) {
  return new Date(time).toTimeString().slice(0, seconds ? 8 : 5);
}

function age(time: string) {
  const seconds = Math.floor((Date.now() - Date.parse(time)) / 1000);
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function body(post: Post) {
  const done = post.agent === "coordinator" && /^\s*\[done\]/i.test(post.text);
  return { done, text: done ? post.text.replace(/^\s*\[done\]\s*/i, "") : post.text };
}

function windowStart(length: number, size: number, index: number) {
  return Math.max(0, Math.min(length - size, index - Math.floor(size / 2)));
}

function rosterRows(frame: BoardFrame, cursor: BoardCursor, size: number): Line[] {
  const members = frame.state.members;
  const counts = new Map<string, number>();
  const models = members.map(frame.modelName);
  const same = models.every((model) => model === models[0]);
  for (const m of members) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const stats = Array.from(counts, ([state, n]) => `${n} ${state}`).join(", ");
  const commonModel = same ? ` · all on ${models[0]}` : "";
  const rows: Line[] = [
    [
      [cursor.pane === "roster" ? "accent" : "text", "Roster"],
      [
        "muted",
        ` · ${members.length} ${members.length === 1 ? "member" : "members"}, ${stats}${commonModel}${cursor.zoom ? " · zoomed" : ""}`,
      ],
    ],
  ];
  const names = members.reduce((max, m) => Math.max(max, m.name.length), 0);
  const icons = { working: "●", waiting: "○", stopped: "◌", killed: "×" };
  const selected = members[cursor.worker];
  const details: string[] = [];
  if (cursor.details === selected.name) {
    const last = frame.lastPosts.get(selected.name);
    details.push(
      `role: ${selected.owner ? "worker" : "coordinator"}`,
      `model: ${models[cursor.worker]} (${selected.model})`,
    );
    if (last) details.push(`last post: #${last.seq}, ${age(last.time)}`);
    details.push(`#${["main", ...selected.channels].join(" #")} · read: ${selected.lastRead}`, selected.brief);
  }
  const count = Math.max(1, size - details.length);
  const start = windowStart(members.length, count, cursor.worker);
  for (let i = start; i < Math.min(members.length, start + count); i++) {
    const member = members[i];
    const active = cursor.pane === "roster" && i === cursor.worker;
    const last = frame.lastPosts.get(member.name);
    const row: Part[] = [
      [active ? "accent" : "text", `${active ? "> " : "  "}🐝 ${member.name.padEnd(names)}  `],
      [statusColors[member.status], `${icons[member.status]} ${member.status}`],
    ];
    if (member.error) row.push(["error", `  ${member.error}`]);
    if (last) row.push(["muted", `  posted ${age(last.time)}`]);
    if (!same) row.push(["muted", `  ${models[i]}`]);
    rows.push(row);
    if (member === selected) for (const info of details) rows.push([["muted", `      ${info}`]]);
  }
  return rows.slice(0, size + 1);
}

function wrapped(text: string, width: number, mask: Mask, indent: number) {
  const pad = " ".repeat(Math.min(indent, Math.max(0, width - 1)));
  return wrapTextWithAnsi(clean(mask.text(text)), Math.max(1, width - pad.length)).map((line) => pad + line);
}

function postRows(frame: BoardFrame, cursor: BoardCursor, size: number, width: number, mask: Mask): Line[] {
  const { posts, state, channel } = frame;
  const filtered = channel || cursor.filter;
  const title: Part[] = [[cursor.pane === "posts" ? "accent" : "text", "Posts"]];
  if (cursor.zoom) title.push(["muted", " · zoomed"]);
  if (channel) title.push(["mdLink", ` · #${channel}`]);
  if (cursor.filter) title.push(["accent", ` · by or to ${cursor.filter}`]);
  title.push(["muted", filtered ? ` · ${posts.length} of ${state.posts.length} loaded` : ` · ${posts.length} total`]);
  const names = state.members.reduce((max, m) => Math.max(max, m.name.length), 0);
  const seqWidth = Math.max(3, String(state.posts.length).length);
  const lines: Line[] = [];
  const start = windowStart(posts.length, size, cursor.post);
  let focus = 0;
  for (let i = start; i < Math.min(posts.length, start + size); i++) {
    const post = posts.at(i);
    if (!post) continue;
    if (i === cursor.post) focus = lines.length;
    const active = cursor.pane !== "roster" && i === cursor.post;
    const { done, text } = body(post);
    const open = cursor.expanded.has(post.seq);
    const row: Part[] = [
      [active ? "accent" : "text", `${active ? "> " : "  "}#${String(post.seq).padEnd(seqWidth)} `],
      ["muted", `${clock(post.time)} `],
      [active ? "accent" : "text", open ? post.agent : post.agent.padEnd(names)],
    ];
    if (post.channel !== "main") row.push(["mdLink", ` #${post.channel}`]);
    if (done) row.push(["success", " ✓ done"]);
    if (!open) row.push(" ", text);
    lines.push(row);
    if (open) lines.push(...wrapped(text, width, mask, 6).slice(0, size - 1));
  }
  const offset = Math.max(0, Math.min(lines.length - size, focus));
  return [title, ...lines.slice(offset, offset + size)];
}

function footer(frame: BoardFrame, cursor: BoardCursor, showMessage: boolean): Line[] {
  const { current, posts, canOpen, canKill, state } = frame;
  const worker = state.members[cursor.worker];
  const roster = cursor.pane === "roster";
  const position = roster
    ? `Member ${cursor.worker + 1}/${state.members.length}: ${worker.name} (${worker.status})`
    : current
      ? `Post ${cursor.post + 1}/${posts.length} (seq #${current.seq} by ${current.agent} at ${clock(current.time, true)}, ${age(current.time)})`
      : "Post 0/0";
  const keys = ["tab switch pane"];
  if (roster) keys.push(cursor.details ? "enter collapse" : "enter details");
  else if (cursor.pane === "message") keys.push("[ ] prev/next post");
  else if (current)
    keys.push(
      showMessage ? "enter hide message" : "enter show message",
      cursor.expanded.has(current.seq) ? "space collapse" : "space expand",
    );
  if (!cursor.filter) keys.push("p filter");
  if (canOpen) keys.push("o open");
  if (canKill) keys.push("shift+k kill");
  if (cursor.pane === "posts") keys.push("f follow");
  keys.push(
    cursor.zoom ? "z restore" : "z zoom",
    cursor.zoom ? "esc restore" : cursor.pane === "message" ? "esc posts" : cursor.filter ? "esc show all" : "esc back",
  );
  return [[["muted", position]], [["muted", `  ${keys.join(" · ")}`]]];
}

function trajectory(
  history: History,
  member: Member,
  cursor: BoardCursor,
  width: number,
  room: number,
  mask: Mask,
  canKill: boolean,
) {
  const header: Line[] = [[["accent", `main › @${member.name}`], " · ", [statusColors[member.status], member.status]]];
  let lines: Line[];
  try {
    const steps = history.read(member);
    const tools = [...new Set(steps.flatMap((step) => (step.tool ? [step.tool] : [])))];
    if (tools.length) header.push([["muted", "Tools"]], tools.join(", "));
    header.push([["accent", `Trajectory — ${member.name} (${steps.length} steps)`]]);
    lines = steps.flatMap<Line>((step) => {
      const tone = step.label.endsWith(" · failed")
        ? "error"
        : / · (pending|interrupted)$/.test(step.label)
          ? "warning"
          : "accent";
      const label: Part = [tone, `● ${step.label}`];
      return cursor.expandSteps ? [[label], ...wrapped(step.body, width, mask, 2)] : [[label, "  ", step.body]];
    });
  } catch {
    lines = [[["error", "Worker history unavailable."]]];
  }
  const size = Math.max(1, room - header.length);
  const scroll = Math.max(0, Math.min(cursor.scroll, lines.length - size));
  const hints: Line[] = [
    [
      [
        "muted",
        `↑/↓ scroll · pgup/pgdown page · ctrl+home top · ctrl+end bottom · Ctrl+O ${cursor.expandSteps ? "collapse" : "expand"}${canKill ? " · shift+k kill" : ""}`,
      ],
    ],
    [["muted", "esc back"]],
  ];
  return { lines: [...header, ...lines.slice(scroll, scroll + size)], hints, scroll, size };
}

export function renderScreen(
  frame: BoardFrame,
  cursor: BoardCursor,
  history: History,
  mask: Mask,
  theme: Theme,
  width: number,
  height: number,
) {
  const { state, current } = frame;
  const rule: Line = [["borderMuted", "─".repeat(width)]];
  const visibleMessage = !!current && cursor.message && !cursor.expanded.has(current.seq);
  const single = cursor.zoom || height < 13;
  const roster = !single || cursor.pane === "roster";
  const posts = !single || cursor.pane === "posts";
  const message = single ? cursor.pane === "message" : visibleMessage;
  let lines: Line[] = [];
  let hints: Line[];
  let scroll = 0;
  let page = Math.max(1, height - 6);
  if (cursor.trace && frame.target) {
    const view = trajectory(history, frame.target, cursor, width, height - 2, mask, frame.canKill);
    lines = view.lines;
    hints = view.hints;
    scroll = view.scroll;
    page = view.size;
  } else {
    const count = state.posts.length;
    const suffix = ` · ${count} ${count === 1 ? "post" : "posts"} · [follow: ${cursor.follow ? "on" : "off"}]`;
    const title = plain(mask.text(state.title));
    const name = truncateToWidth(title, Math.max(8, width - visibleWidth(suffix) - 14), "…");
    lines.push([
      ["accent", `Swarm board "${name}"`],
      ["muted", suffix],
    ]);
    const panels = Number(roster) + Number(posts) + Number(message);
    // Title, two footer rows and a rule above each heading and footer.
    let room = Math.max(panels, height - 4 - panels * 2);
    if (roster) {
      const limit = single
        ? room
        : Math.min(room - 1 - Number(message), Math.max(1, Math.floor(room / 3) + (cursor.details ? 5 : 0)));
      const rows = rosterRows(frame, cursor, limit);
      lines.push(rule, ...rows);
      room -= rows.length - 1;
      if (cursor.pane === "roster") page = limit;
    }
    if (posts) {
      const limit = message ? Math.max(1, Math.floor(room / 2)) : room;
      const rows = postRows(frame, cursor, limit, width, mask);
      lines.push(rule, ...rows);
      room -= rows.length - 1;
      if (cursor.pane === "posts") page = limit;
    }
    if (message && current) {
      const { done, text } = body(current);
      const heading: Part[] = [
        [cursor.pane === "message" ? "accent" : "text", "Message"],
        ["muted", ` · #${current.seq} ${current.agent}`],
      ];
      if (done) heading.push(["success", " ✓ done"]);
      heading.push(["muted", ` · ${clock(current.time, true)}${cursor.zoom ? " · zoomed" : ""}`]);
      const bodyLines = wrapped(text, width, mask, 2);
      scroll = Math.max(0, Math.min(cursor.scroll, bodyLines.length - room));
      lines.push(rule, heading, ...bodyLines.slice(scroll, scroll + room));
      if (cursor.pane === "message") page = room;
    }
    hints = footer(frame, cursor, message);
  }
  if (cursor.confirm) hints[1] = [["warning", `Kill @${cursor.confirm}? (y/n)`]];
  else if (cursor.notice) hints[1] = [["error", cursor.notice]];
  const bottom = cursor.trace ? hints : [rule, ...hints];
  const room = Math.max(0, height - bottom.length);
  lines = lines.slice(0, room);
  while (lines.length < room) lines.push("");
  lines.push(...bottom.slice(-height));
  return {
    scroll,
    page,
    lines: lines.map((line) => (line === "" ? "" : truncateToWidth(renderLine(line, theme, mask), width, "…"))),
  };
}
