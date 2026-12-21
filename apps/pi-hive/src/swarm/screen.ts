import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Mask } from "../runtime/masking.ts";
import { address, type Member, type State, stripCoordinatorDone } from "./board.ts";
import type { Post, Posts } from "./feed.ts";
import type { History, Step } from "./history.ts";
import type { SwarmLiveTelemetry } from "./runtime.ts";

function clean(value: string) {
  return stripTerminalSequences(value).replaceAll("\r", "");
}

type Part = string | [ThemeColor, string];
type Line = string | Part[];

export const statusColors = {
  working: "success",
  waiting: "mdLink",
  stopped: "warning",
  killed: "error",
} as const satisfies Record<Member["status"], ThemeColor>;

export const statusIcons = {
  working: "●",
  waiting: "○",
  stopped: "◌",
  killed: "×",
} as const satisfies Record<Member["status"], string>;

function highlight(text: string, theme: Theme) {
  return text.replace(/(?<![\p{L}\p{N}_@])@#?[\w-]+|\[(?:done|blocked|stall)\]/giu, (token, offset) => {
    if (token.startsWith("@")) return address(text.slice(offset)) ? theme.fg("accent", token) : token;
    const lower = token.toLowerCase();
    return theme.fg(lower === "[done]" ? "success" : lower === "[stall]" ? "warning" : "error", token);
  });
}

export function plain(value: string) {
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

export type BoardHitTarget =
  | { kind: "roster"; workerIndex: number; memberName: string }
  | { kind: "post"; postIndex: number; seq: number }
  | { kind: "step"; stepIndex: number }
  | { kind: "pane"; pane: Pane | "trace" };

export interface BoardHitMap {
  readonly rows: readonly (BoardHitTarget | undefined)[];
  readonly rosterRange?: { start: number; end: number };
  readonly postsRange?: { start: number; end: number };
  readonly messageRange?: { start: number; end: number };
  readonly traceRange?: { start: number; end: number };
  readonly overviewRange?: { start: number; end: number };
}

export interface BoardCursor {
  pane: Pane;
  worker: number;
  post: number;
  follow: boolean;
  zoom: boolean;
  overview?: boolean;
  message: boolean;
  details?: string;
  filter?: string;
  expanded: Set<number>;
  trace?: string;
  expandSteps: boolean;
  expandedSteps?: Set<number>;
  traceFollow?: boolean;
  scroll: number;
  confirm?: string;
  notice?: string;
}

export interface BoardFrame {
  state: State;
  boardId?: string;
  startedAt?: number;
  posts: Pick<Posts, "length" | "at">;
  current?: Post;
  target?: Member;
  canOpen: boolean;
  canKill: boolean;
  channel?: string;
  lastPosts: ReadonlyMap<string, Pick<Post, "seq" | "time">>;
  modelName: (member: Member) => string;
  telemetry?: ReadonlyMap<string, Readonly<SwarmLiveTelemetry>>;
}

export interface RenderedBoardScreen {
  readonly scroll: number;
  readonly maxScroll: number;
  readonly page: number;
  readonly totalSteps: number;
  readonly hitMap: BoardHitMap;
  readonly lines: string[];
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

export function formatTokens(count: number) {
  if (count <= 0) return "";
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

export function formatCost(cost?: number) {
  if (!cost || cost <= 0) return "";
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

export function formatElapsed(startedAt?: number, now = Date.now()) {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

function firstLine(value: string) {
  const head = value.length > 400 ? value.slice(0, 400) : value;
  return plain(head).replace(/\s+/g, " ").trim();
}

function body(post: Post) {
  return post.agent === "coordinator" ? stripCoordinatorDone(post.text) : { done: false, text: post.text };
}

function windowStart(length: number, size: number, index: number) {
  return Math.max(0, Math.min(length - size, index - Math.floor(size / 2)));
}

export function liveActivity(member: Member, live?: Readonly<SwarmLiveTelemetry>, now = Date.now()) {
  if (!live || member.status !== "working") return undefined;
  const elapsed = formatElapsed(live.turnStartedAt, now);
  const label = live.currentTool
    ? (live.activity ?? live.currentTool)
    : (live.liveTool ?? live.liveKind ?? live.activity ?? "thinking");
  return elapsed ? `${label} (${elapsed})` : label;
}

function rosterRows(
  frame: BoardFrame,
  cursor: BoardCursor,
  size: number,
  now: number,
): { line: Line; hit?: BoardHitTarget }[] {
  const members = frame.state.members;
  const counts = new Map<string, number>();
  const models = members.map(frame.modelName);
  const same = models.every((model) => model === models[0]);
  for (const m of members) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const stats = Array.from(counts, ([state, n]) => `${n} ${state}`).join(", ");
  const commonModel = same ? ` · all on ${models[0]}` : "";
  const rows: { line: Line; hit?: BoardHitTarget }[] = [
    {
      line: [
        [cursor.pane === "roster" ? "accent" : "text", "Roster"],
        [
          "muted",
          ` · ${members.length} ${members.length === 1 ? "member" : "members"}, ${stats}${commonModel}${cursor.zoom ? " · zoomed" : ""}`,
        ],
      ],
      hit: { kind: "pane", pane: "roster" },
    },
  ];
  const names = members.reduce((max, m) => Math.max(max, m.name.length), 0);
  const icons = statusIcons;
  const selected = members[cursor.worker];
  const details: string[] = [];
  if (selected && cursor.details === selected.name) {
    const last = frame.lastPosts.get(selected.name);
    const live = frame.telemetry?.get(selected.name);
    details.push(
      `role: ${selected.owner ? "worker" : "coordinator"}`,
      `model: ${models[cursor.worker]} (${selected.model})`,
    );
    if (selected.isolated) {
      details.push(`workspace: ${selected.workspace ?? "share"} · cwd: ${selected.cwd}`);
    }
    if (selected.allowChecks) {
      details.push(selected.checks?.length ? `checks: ${selected.checks.join(", ")}` : "checks: allowed");
    }
    if (live && (live.turns > 0 || live.usage.totalTokens > 0)) {
      const tok = formatTokens(live.usage.totalTokens);
      const cost = formatCost(live.usage.cost);
      details.push(`live: ${[live.turns > 0 ? `${live.turns}t` : "", tok, cost].filter(Boolean).join(" · ")}`);
    }
    if (last) details.push(`last post: #${last.seq}, ${age(last.time)}`);
    details.push(`#${["main", ...selected.channels].join(" #")} · read: ${selected.lastRead}`, selected.brief);
  }
  const count = Math.max(1, size - details.length);
  const start = windowStart(members.length, count, cursor.worker);
  for (let i = start; i < Math.min(members.length, start + count); i++) {
    const member = members[i];
    const active = cursor.pane === "roster" && i === cursor.worker;
    const last = frame.lastPosts.get(member.name);
    const live = frame.telemetry?.get(member.name);
    const row: Part[] = [
      [active ? "accent" : "text", `${active ? "> " : "  "}`],
      [statusColors[member.status], `${icons[member.status]} `],
      [active ? "accent" : "text", `${member.name.padEnd(names)}  `],
      [statusColors[member.status], member.status.padEnd(7)],
    ];
    if (live) {
      const metrics = [
        live.turns > 0 ? `${live.turns}t` : "",
        formatTokens(live.usage.totalTokens),
        formatCost(live.usage.cost),
      ].filter(Boolean);
      if (metrics.length) row.push(["muted", `  ${metrics.join(" · ")}`]);
    }
    const activity = liveActivity(member, live, now);
    if (activity) row.push(["muted", `  ${activity}`]);
    else if (member.error) row.push(["error", `  ${member.error}`]);
    else if (last) row.push(["muted", `  posted ${age(last.time)}`]);
    if (!same) row.push(["muted", `  ${models[i]}`]);
    const hit: BoardHitTarget = { kind: "roster", workerIndex: i, memberName: member.name };
    rows.push({ line: row, hit });
    if (member === selected) {
      for (const info of details) rows.push({ line: [["muted", `      ${info}`]], hit });
    }
  }
  return rows.slice(0, size + 1);
}

function wrapped(text: string, width: number, mask: Mask, indent: number) {
  const pad = " ".repeat(Math.min(indent, Math.max(0, width - 1)));
  return wrapTextWithAnsi(clean(mask.text(text)), Math.max(1, width - pad.length)).map((line) => pad + line);
}

function postRows(
  frame: BoardFrame,
  cursor: BoardCursor,
  size: number,
  width: number,
  mask: Mask,
): { line: Line; hit?: BoardHitTarget }[] {
  const { posts, state, channel } = frame;
  const filtered = channel || cursor.filter;
  const title: Part[] = [[cursor.pane === "posts" ? "accent" : "text", "Posts"]];
  if (cursor.zoom) title.push(["muted", " · zoomed"]);
  if (channel) title.push(["mdLink", ` · #${channel}`]);
  if (cursor.filter) title.push(["accent", ` · by or to ${cursor.filter}`]);
  title.push(["muted", filtered ? ` · ${posts.length} of ${state.posts.length} loaded` : ` · ${posts.length} total`]);
  const names = state.members.reduce((max, m) => Math.max(max, m.name.length), 0);
  const seqWidth = Math.max(3, String(state.posts.length).length);
  const items: { line: Line; hit: BoardHitTarget }[] = [];
  const start = windowStart(posts.length, size, cursor.post);
  let focus = 0;
  for (let i = start; i < Math.min(posts.length, start + size); i++) {
    const post = posts.at(i);
    if (!post) continue;
    if (i === cursor.post) focus = items.length;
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
    const hit: BoardHitTarget = { kind: "post", postIndex: i, seq: post.seq };
    items.push({ line: row, hit });
    if (open) {
      for (const wrappedLine of wrapped(text, width, mask, 6).slice(0, size - 1)) {
        items.push({ line: wrappedLine, hit });
      }
    }
  }
  const offset = Math.max(0, Math.min(items.length - size, focus));
  return [{ line: title, hit: { kind: "pane", pane: "posts" } }, ...items.slice(offset, offset + size)];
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
  const keys = ["tab pane"];
  if (roster) keys.push(cursor.details ? "enter collapse" : "enter details");
  else if (cursor.pane === "message") keys.push("[ ] prev/next");
  else if (current)
    keys.push(
      showMessage ? "enter hide" : "enter message",
      cursor.expanded.has(current.seq) ? "space collapse" : "space expand",
    );
  if (!cursor.filter) keys.push("p filter");
  if (canOpen) keys.push("o open");
  if (canKill) keys.push("shift+k kill");
  if (cursor.pane === "posts") keys.push("f follow");
  keys.push(
    "v overview",
    cursor.zoom ? "z restore" : "z zoom",
    cursor.zoom ? "esc restore" : cursor.pane === "message" ? "esc posts" : cursor.filter ? "esc show all" : "esc back",
  );
  return [[["muted", position]], [["muted", `  ${keys.join(" · ")}`]]];
}

function renderOverview(frame: BoardFrame, cursor: BoardCursor, width: number, room: number, now: number) {
  const { state, boardId, startedAt, lastPosts, telemetry } = frame;
  const rule: Line = [["borderMuted", "─".repeat(width)]];
  const statusLabel = state.completed ? "completed" : "active";
  const statusColor: ThemeColor = state.completed ? "mdLink" : "success";
  const title = plain(state.title);
  const shortId = boardId ? boardId.slice(0, 8) : undefined;
  let totalTurns = 0;
  let totalTokens = 0;
  let totalCost = 0;
  if (telemetry) {
    for (const stats of telemetry.values()) {
      totalTurns += stats.turns;
      totalTokens += stats.usage.totalTokens;
      totalCost += stats.usage.cost ?? 0;
    }
  }
  const summaryParts: string[] = [];
  const elapsed = formatElapsed(startedAt, now);
  if (elapsed) summaryParts.push(`elapsed ${elapsed}`);
  summaryParts.push(`${state.posts.length} ${state.posts.length === 1 ? "post" : "posts"}`);
  if (totalTurns > 0) summaryParts.push(`${totalTurns}t`);
  const tok = formatTokens(totalTokens);
  if (tok) summaryParts.push(tok);
  const cost = formatCost(totalCost);
  if (cost) summaryParts.push(cost);

  const headerRows: { line: Line; hit?: BoardHitTarget }[] = [
    {
      line: [
        ["accent", `Swarm overview · "${truncateToWidth(title, Math.max(12, width - 38), "…")}"`],
        ["muted", " · "],
        [statusColor, statusLabel],
        ...(shortId ? ([["muted", ` · id ${shortId}`]] as Part[]) : []),
      ],
    },
    { line: [["muted", summaryParts.join(" · ")]] },
  ];

  const bodyRows: { line: Line; hit?: BoardHitTarget }[] = [];
  const counts = new Map<string, number>();
  for (const m of state.members) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const breakdown = Array.from(counts, ([st, n]) => `${n} ${st}`).join(", ");
  bodyRows.push({ line: rule });
  bodyRows.push({
    line: [
      ["accent", "Members"],
      ["muted", ` · ${state.members.length} (${breakdown})`],
    ],
  });
  const namesWidth = state.members.reduce((max, m) => Math.max(max, m.name.length), 0);
  for (let i = 0; i < state.members.length; i++) {
    const member = state.members[i];
    const live = telemetry?.get(member.name);
    const last = lastPosts.get(member.name);
    const row: Part[] = [
      ["text", "  "],
      [statusColors[member.status], `${statusIcons[member.status]} `],
      ["text", `${member.name.padEnd(namesWidth)}  `],
      [statusColors[member.status], member.status.padEnd(7)],
    ];
    if (member.isolated) row.push(["mdLink", `  [${member.workspace ?? "share"}]`]);
    if (last) row.push(["muted", `  #${last.seq} (${age(last.time)})`]);
    if (live) {
      const metrics = [
        live.turns > 0 ? `${live.turns}t` : "",
        formatTokens(live.usage.totalTokens),
        formatCost(live.usage.cost),
      ].filter(Boolean);
      if (metrics.length) row.push(["muted", `  ${metrics.join(" · ")}`]);
    }
    const activity = liveActivity(member, live, now);
    if (activity) row.push(["muted", `  ${activity}`]);
    else if (member.error) row.push(["error", `  ${member.error}`]);
    bodyRows.push({ line: row, hit: { kind: "roster", workerIndex: i, memberName: member.name } });
  }

  const isolatedMembers = state.members
    .map((member, index) => ({ member, index }))
    .filter(({ member }) => member.isolated && member.status !== "killed");
  if (isolatedMembers.length > 0) {
    bodyRows.push({ line: rule });
    bodyRows.push({
      line: [
        ["accent", "Isolated workspaces"],
        ["muted", ` · ${isolatedMembers.length} active (diff/land before kill or [done])`],
      ],
    });
    for (const { member, index } of isolatedMembers) {
      bodyRows.push({
        line: [
          ["text", `  ${member.name} `],
          ["mdLink", `[${member.workspace ?? "share"}]`],
          ["muted", `  ${member.cwd}`],
        ],
        hit: { kind: "roster", workerIndex: index, memberName: member.name },
      });
    }
  }

  if (state.channels.length > 1) {
    bodyRows.push({ line: rule });
    bodyRows.push({
      line: [
        ["accent", "Channels"],
        ["muted", ` · ${state.channels.length}`],
      ],
    });
    for (const ch of state.channels) {
      if (ch.archived) continue;
      const subscribers = state.members.filter(
        (m) =>
          m.status !== "killed" && (ch.name === "main" || m.name === "coordinator" || m.channels.includes(ch.name)),
      ).length;
      bodyRows.push({
        line: [
          ["mdLink", `  #${ch.name}`],
          ["muted", `  ${subscribers} ${subscribers === 1 ? "member" : "members"}${ch.topic ? ` · ${ch.topic}` : ""}`],
        ],
      });
    }
  }

  const milestones: { post: Post; index: number }[] = [];
  for (let i = frame.posts.length - 1; i >= 0 && milestones.length < 6; i--) {
    const p = frame.posts.at(i);
    if (p && /\[(?:done|blocked|stall)(?:[\s:/-][^\]]*)?\]/i.test(p.text)) {
      milestones.push({ post: p, index: i });
    }
  }
  milestones.reverse();
  if (milestones.length > 0) {
    bodyRows.push({ line: rule });
    bodyRows.push({
      line: [
        ["accent", "Recent milestones"],
        ["muted", ` · ${milestones.length}`],
      ],
    });
    for (const { post, index } of milestones) {
      bodyRows.push({
        line: [
          ["text", `  #${post.seq} `],
          ["muted", `${clock(post.time)} `],
          ["accent", `${post.agent}  `],
          firstLine(post.text),
        ],
        hit: { kind: "post", postIndex: index, seq: post.seq },
      });
    }
  }

  const size = Math.max(1, room - headerRows.length);
  const maxScroll = Math.max(0, bodyRows.length - size);
  const scroll = Math.max(0, Math.min(cursor.scroll, maxScroll));
  const hints: Line[] = [
    [["muted", `Overview · ${state.members.length} members · ${state.posts.length} posts`]],
    [["muted", "  ↑/↓ scroll · click worker to trace · v board · esc board · alt+w close"]],
  ];
  return {
    rows: [...headerRows, ...bodyRows.slice(scroll, scroll + size)],
    overviewRange: { start: headerRows.length, end: headerRows.length + size },
    hints,
    scroll,
    maxScroll,
    size,
  };
}

function liveStepsFor(
  member: Member,
  diskSteps: readonly Step[],
  live?: Readonly<SwarmLiveTelemetry>,
  now = Date.now(),
) {
  const steps = [...diskSteps];
  if (member.status === "working" && live) {
    if (steps.length === 0 && live.taskSummary) {
      steps.push({ label: "Assignment", body: live.taskSummary });
    }
    const elapsed = formatElapsed(live.turnStartedAt, now);
    const suffix = elapsed ? ` (${elapsed})` : "";
    if (live.currentTool) {
      const pendingLabel = `${live.currentTool} · pending`;
      if (!steps.some((step) => step.label === pendingLabel)) {
        steps.push({
          tool: live.currentTool,
          label: `${pendingLabel}${suffix}`,
          body: live.liveKind === "tool_output" && live.liveText ? live.liveText : (live.activity ?? ""),
        });
      }
    } else if (live.liveKind === "toolcall" && live.liveTool) {
      steps.push({ label: `${live.liveTool} · streaming${suffix}`, body: live.liveText ?? "" });
    } else if (live.liveKind === "text") {
      steps.push({ label: `writing · pending${suffix}`, body: live.liveText ?? "" });
    } else {
      steps.push({ label: `thinking · pending${suffix}`, body: live.liveText ?? "" });
    }
  } else if (steps.length === 0 && member.error) {
    steps.push({ label: "error", body: member.error });
  }
  return steps;
}

function trajectory(
  history: History,
  member: Member,
  live: Readonly<SwarmLiveTelemetry> | undefined,
  cursor: BoardCursor,
  width: number,
  room: number,
  mask: Mask,
  canKill: boolean,
  now: number,
) {
  const stats: string[] = [];
  if (live) {
    if (live.turns > 0) stats.push(`${live.turns}t`);
    const tok = formatTokens(live.usage.totalTokens);
    if (tok) stats.push(tok);
    const cost = formatCost(live.usage.cost);
    if (cost) stats.push(cost);
    const elapsed = formatElapsed(live.startedAt, now);
    if (elapsed) stats.push(elapsed);
  }
  const header: Line[] = [
    [
      ["accent", `main › @${member.name}`],
      " · ",
      [statusColors[member.status], member.status],
      ...(stats.length ? ([["muted", ` · ${stats.join(" · ")}`]] as Part[]) : []),
    ],
  ];
  let visual: { line: Line; stepIndex?: number }[];
  let totalSteps = 0;
  try {
    const steps = liveStepsFor(member, history.read(member), live, now);
    totalSteps = steps.length;
    const tools = [...new Set(steps.flatMap((step) => (step.tool ? [step.tool] : [])))];
    if (tools.length && room >= 6) header.push([["muted", `Tools: ${tools.join(", ")}`]]);
    header.push([["accent", `Trajectory — ${member.name} (${steps.length} steps)`]]);
    visual = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const tone: ThemeColor =
        step.label === "error" || step.label.endsWith(" · failed")
          ? "error"
          : / · (pending|streaming|interrupted)(?: \([^)]+\))?$/.test(step.label)
            ? "warning"
            : "accent";
      const label: Part = [tone, `● ${step.label}`];
      const open = cursor.expandSteps || Boolean(cursor.expandedSteps?.has(i));
      if (open && step.body.trim()) {
        visual.push({ line: [label], stepIndex: i });
        for (const bodyLine of wrapped(step.body, width, mask, 2)) visual.push({ line: bodyLine, stepIndex: i });
      } else {
        const preview = firstLine(step.body);
        visual.push({ line: preview ? [label, "  ", preview] : [label], stepIndex: i });
      }
    }
  } catch {
    visual = [{ line: [["error", "Worker history unavailable."]] }];
  }
  const size = Math.max(1, room - header.length);
  const maxScroll = Math.max(0, visual.length - size);
  const scroll = cursor.traceFollow ? maxScroll : Math.max(0, Math.min(cursor.scroll, maxScroll));
  const hints: Line[] = [
    [
      [
        "muted",
        `↑/↓ scroll · pgup/pgdn page · Ctrl+O ${cursor.expandSteps ? "collapse" : "expand"} · f follow${cursor.traceFollow ? " (on)" : ""}${canKill ? " · shift+k kill" : ""}`,
      ],
    ],
    [["muted", "esc back · alt+w close"]],
  ];
  const headerRows = header.map((line) => ({ line, hit: { kind: "pane", pane: "trace" } as BoardHitTarget }));
  const bodyRows = visual.slice(scroll, scroll + size).map((item) => ({
    line: item.line,
    hit:
      item.stepIndex !== undefined
        ? ({ kind: "step", stepIndex: item.stepIndex } as BoardHitTarget)
        : ({ kind: "pane", pane: "trace" } as BoardHitTarget),
  }));
  return {
    rows: [...headerRows, ...bodyRows],
    traceRange: { start: headerRows.length, end: headerRows.length + size },
    hints,
    scroll,
    maxScroll,
    size,
    totalSteps,
  };
}

export function renderScreen(
  frame: BoardFrame,
  cursor: BoardCursor,
  history: History,
  mask: Mask,
  theme: Theme,
  width: number,
  height: number,
  now = Date.now(),
): RenderedBoardScreen {
  const { state, current } = frame;
  const rule: Line = [["borderMuted", "─".repeat(width)]];
  const visibleMessage = !!current && cursor.message && !cursor.expanded.has(current.seq);
  const single = cursor.zoom || height < 13;
  const roster = !single || cursor.pane === "roster";
  const posts = !single || cursor.pane === "posts";
  const message = single ? cursor.pane === "message" : visibleMessage;
  const lines: Line[] = [];
  const hitRows: (BoardHitTarget | undefined)[] = [];
  const pushRow = (line: Line, hit?: BoardHitTarget) => {
    lines.push(line);
    hitRows.push(hit);
  };
  let hints: Line[];
  let scroll = 0;
  let maxScroll = 0;
  let page = Math.max(1, height - 6);
  let totalSteps = 0;
  let rosterRange: { start: number; end: number } | undefined;
  let postsRange: { start: number; end: number } | undefined;
  let messageRange: { start: number; end: number } | undefined;
  let traceRange: { start: number; end: number } | undefined;
  let overviewRange: { start: number; end: number } | undefined;

  if (cursor.trace && frame.target) {
    const live = frame.telemetry?.get(frame.target.name);
    const view = trajectory(history, frame.target, live, cursor, width, height - 2, mask, frame.canKill, now);
    for (const row of view.rows) pushRow(row.line, row.hit);
    hints = view.hints;
    scroll = view.scroll;
    maxScroll = view.maxScroll;
    page = view.size;
    totalSteps = view.totalSteps;
    traceRange = view.traceRange;
  } else if (cursor.overview) {
    const view = renderOverview(frame, cursor, width, height - 3, now);
    for (const row of view.rows) pushRow(row.line, row.hit);
    hints = view.hints;
    scroll = view.scroll;
    maxScroll = view.maxScroll;
    page = view.size;
    overviewRange = view.overviewRange;
  } else {
    const count = state.posts.length;
    const suffix = ` · ${count} ${count === 1 ? "post" : "posts"} · [follow: ${cursor.follow ? "on" : "off"}]`;
    const title = plain(mask.text(state.title));
    const name = truncateToWidth(title, Math.max(8, width - visibleWidth(suffix) - 14), "…");
    pushRow([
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
      const rows = rosterRows(frame, cursor, limit, now);
      pushRow(rule);
      const start = lines.length;
      for (const row of rows) pushRow(row.line, row.hit);
      rosterRange = { start: start + 1, end: lines.length };
      room -= rows.length - 1;
      if (cursor.pane === "roster") page = limit;
    }
    if (posts) {
      const limit = message ? Math.max(1, Math.floor(room / 2)) : room;
      const rows = postRows(frame, cursor, limit, width, mask);
      pushRow(rule);
      const start = lines.length;
      for (const row of rows) pushRow(row.line, row.hit);
      postsRange = { start: start + 1, end: lines.length };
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
      maxScroll = Math.max(0, bodyLines.length - room);
      scroll = Math.max(0, Math.min(cursor.scroll, maxScroll));
      pushRow(rule);
      pushRow(heading, { kind: "pane", pane: "message" });
      const start = lines.length;
      for (const bodyLine of bodyLines.slice(scroll, scroll + room)) {
        pushRow(bodyLine, { kind: "pane", pane: "message" });
      }
      messageRange = { start, end: Math.max(start + 1, lines.length) };
      if (cursor.pane === "message") page = room;
    }
    hints = footer(frame, cursor, message);
  }
  if (cursor.confirm) hints[1] = [["warning", `Kill @${cursor.confirm}? (y/n)`]];
  else if (cursor.notice) hints[1] = [["error", cursor.notice]];
  const bottom = cursor.trace ? hints : [rule, ...hints];
  const room = Math.max(0, height - bottom.length);
  lines.length = Math.min(lines.length, room);
  hitRows.length = lines.length;
  while (lines.length < room) pushRow("");
  for (const row of bottom.slice(-height)) pushRow(row);
  return {
    scroll,
    maxScroll,
    page,
    totalSteps,
    hitMap: {
      rows: hitRows.slice(0, height),
      rosterRange,
      postsRange,
      messageRange,
      traceRange,
      overviewRange,
    },
    lines: lines
      .slice(0, height)
      .map((line) => (line === "" ? "" : truncateToWidth(renderLine(line, theme, mask), width, "…"))),
  };
}
