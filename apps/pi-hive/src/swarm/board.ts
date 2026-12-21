import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { hiveRoot, string } from "../runtime/values.ts";
import type { Workspace } from "../runtime/workspace.ts";
import { Feed, firstAfter, type Post, type Posts } from "./feed.ts";

export interface Member {
  name: string;
  owner: string;
  node: string;
  model: string;
  thinkingLevel?: ModelThinkingLevel;
  status: "waiting" | "working" | "killed" | "stopped";
  channels: string[];
  lastRead: number;
  seen: number[];
  waitSince: number;
  mentionsOnly: boolean;
  nudged: number;
  brief: string;
  cwd: string;
  workspace?: Workspace;
  files?: string[];
  isolated?: boolean;
  allowChecks?: boolean;
  checks?: string[];
  baseCommit?: string;
  file?: string;
  fork?: string;
  error?: string;
  inFlight?: number;
  retryAfter?: number;
}
interface Channel {
  name: string;
  creator: string;
  topic: string;
  archived: boolean;
}
export interface State {
  project: string;
  title: string;
  createdAt?: string;
  members: Member[];
  channels: Channel[];
  posts: Posts;
  completed: boolean;
  shellForbidden?: boolean;
}

export function member(s: State, name: string) {
  const row = s.members.find((m) => m.name === name);
  if (!row) throw new Error(`No such member: ${name}`);
  return row;
}

export function live(s: State, name: string) {
  const row = member(s, name);
  if (row.status === "killed") throw new Error(`${name} was killed.`);
  return row;
}

export function makeMember(
  s: State,
  name: string,
  owner: string,
  node: string,
  model: string,
  brief: string,
  cwd: string,
  channels: string[],
): Member {
  if (name !== "coordinator" && (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) || /^(all$|coordinator-)/.test(name)))
    throw new Error(`Invalid or reserved worker name: ${name}`);
  if (s.members.some((m) => m.name === name)) throw new Error(`${name} already exists.`);
  if (s.members.filter((m) => m.status !== "killed" && m.name !== "coordinator").length >= 32)
    throw new Error("Swarm live worker limit reached.");
  for (const ch of channels) activeChannel(s, ch);
  const start = s.posts.length;
  const row: Member = {
    name,
    owner,
    node,
    model,
    status: "waiting",
    channels: [...new Set(channels.filter((c) => c !== "main"))],
    lastRead: start,
    seen: [],
    waitSince: start,
    nudged: start,
    mentionsOnly: true,
    brief,
    cwd,
  };
  s.members.push(row);
  return row;
}

function channelRow(s: State, name: string) {
  const target = s.channels.find((c) => c.name === name);
  if (!target) throw new Error(`Unknown channel: ${name}`);
  return target;
}
function activeChannel(s: State, name: string) {
  const row = channelRow(s, name);
  if (row.archived) throw new Error(`Archived channel: ${name}`);
  return row;
}

function subscribed(m: Member, ch: string) {
  return (
    ch === "main" || m.name === "coordinator" || /^(monitor|narrator)(-\d+)?$/.test(m.name) || m.channels.includes(ch)
  );
}

// A mentions-only wake needs only posts by others that mention the member or reach one of its channels.
export function addressedTo(m: Member, p: Post) {
  return p.agent !== m.name && (p.mentions.includes(m.name) || (p.channel !== "main" && subscribed(m, p.channel)));
}

export function channelAction(s: State, actor: Member, input: Record<string, unknown>) {
  const op = input.op;
  if (op === "list")
    return s.channels.map((c) => ({
      ...c,
      subscribers: s.members.filter((m) => m.status !== "killed" && subscribed(m, c.name)).length,
    }));
  const channel = string(input.channel, "channel");
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(channel) || ["main", "here", "all"].includes(channel))
    throw new Error("Invalid or reserved channel.");
  if (op === "create") {
    if (s.channels.some((c) => c.name === channel)) throw new Error("Channel already exists.");
    const row = { name: channel, creator: actor.name, topic: String(input.topic ?? ""), archived: false };
    s.channels.push(row);
    return row;
  }
  const row = activeChannel(s, channel);
  if (op === "archive") {
    if (actor.name !== "coordinator" && row.creator !== actor.name)
      throw new Error("Only the creator or coordinator can archive a channel.");
    row.archived = true;
    for (const m of s.members) m.channels = m.channels.filter((c) => c !== channel);
    return row;
  }
  const target = live(s, String(input.name ?? actor.name));
  if (actor.name !== "coordinator" && actor !== target && target.owner !== actor.name)
    throw new Error("Not your worker.");
  if (op === "subscribe") target.channels = [...new Set([...target.channels, channel])];
  else if (op === "unsubscribe") target.channels = target.channels.filter((c) => c !== channel);
  else throw new Error("Unknown channel operation.");
  return { name: target.name, channels: target.channels };
}

export function group(s: State, name: string) {
  const exact = s.members.find((m) => m.name === name);
  return exact
    ? [exact]
    : s.members.filter((m) => m.name.startsWith(`${name}-`) && /^\d+$/.test(m.name.slice(name.length + 1)));
}

// A helper keeps its original ownership even if it must report to a surviving manager.
export function reportTo(s: State, actor: Member) {
  let manager = member(s, actor.owner);
  while (manager.status === "killed" && manager.owner) manager = member(s, manager.owner);
  return manager;
}

export function address(text: string) {
  return /^@(#?[a-z0-9][a-z0-9_-]*)(?![\p{L}\p{N}_@/-]|\.[\p{L}\p{N}_-])/u.exec(text)?.[1];
}

function parseStatusTag(body: string): { mentions: string[]; tag?: "done" | "blocked"; rest: string } {
  let rest = body.trim();
  const mentions: string[] = [];
  while (rest.startsWith("@")) {
    const name = address(rest);
    if (!name) break;
    mentions.push(name);
    rest = rest.slice(name.length + 1).replace(/^[\s,:]+/, "");
  }
  const match = /^\[(done|blocked)(?:[\s:/-][^\]]*)?\]\s*/i.exec(rest);
  if (!match) return { mentions, rest };
  return {
    mentions,
    tag: match[1].toLowerCase() as "done" | "blocked",
    rest: rest.slice(match[0].length),
  };
}

export function isCoordinatorDone(body: string): boolean {
  const parsed = parseStatusTag(body);
  return parsed.tag === "done" && parsed.mentions.every((name) => name === "all");
}

export function stripCoordinatorDone(body: string): { done: boolean; text: string } {
  const parsed = parseStatusTag(body);
  if (parsed.tag !== "done" || !parsed.mentions.every((name) => name === "all")) {
    return { done: false, text: body };
  }
  return { done: true, text: parsed.rest };
}

// Recognizes @manager [done], @manager @peer [done W2-1], @peer @manager [blocked], etc.
export function isManagerReport(body: string, manager: string): boolean {
  const parsed = parseStatusTag(body);
  return parsed.tag !== undefined && parsed.mentions.includes(manager);
}

export function post(s: State, actor: Member, body: string, channel = actor.channels[0] ?? "main") {
  activeChannel(s, channel);
  string(body, "text");
  if (Buffer.byteLength(body) > 65536) throw new Error("Message exceeds 65536 bytes.");
  const recipients = new Set<string>(),
    warnings: string[] = [];
  const plain = body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, "");
  const names = new Set<string>();
  for (const match of plain.matchAll(/(?<![\p{L}\p{N}_@])@/gu)) {
    const name = address(plain.slice(match.index));
    if (name) names.add(name);
  }
  for (const name of names) {
    if (name === "#main") throw new Error("Use @all for the main channel.");
    if (["name", "mention", "worker-name"].includes(name) && !s.members.some((m) => m.name === name))
      throw new Error("Use a real member name or quote the example.");
    let targets: Member[];
    if (name.startsWith("#")) {
      const ch = name.slice(1);
      targets = s.channels.some((c) => c.name === ch && !c.archived) ? s.members.filter((m) => subscribed(m, ch)) : [];
    } else if (name === actor.owner) targets = [reportTo(s, actor)];
    else targets = name === "all" ? s.members : group(s, name);
    const coordinator = member(s, "coordinator");
    if (
      !targets.some(
        (m) =>
          m.status !== "killed" &&
          !(m.status === "stopped" && m.owner === "coordinator" && m.node !== coordinator.node),
      )
    )
      warnings.push(`No live target for @${name}`);
    for (const m of targets) if (m !== actor && m.status !== "killed") recipients.add(m.name);
  }
  const seq = s.posts.length + 1;
  const visible = s.members
    .filter((m) => subscribed(m, channel) || recipients.has(m.name) || m === actor)
    .map((m) => m.name);
  const row: Post = {
    seq,
    agent: actor.name,
    text: body,
    time: new Date().toISOString(),
    channel,
    mentions: [...recipients],
    visible,
  };
  s.posts.push(row);
  markSeen(s, actor, [row]);
  if (actor.name === "coordinator" && isCoordinatorDone(body)) {
    // Publishing the result parks the team. Only an explicit kill is irreversible.
    s.completed = true;
    for (const worker of s.members) {
      if (worker.status === "killed") continue;
      worker.status = "waiting";
      delete worker.inFlight;
      delete worker.retryAfter;
      worker.waitSince = seq;
      markSeen(s, worker, [row]);
    }
  }
  return { seq, warnings };
}

function mentionsDirectly(s: State, p: Post, target: Member) {
  if (!p.mentions.includes(target.name)) return false;
  const plain = p.text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, "");
  for (const match of plain.matchAll(/(?<![\p{L}\p{N}_@])@/gu)) {
    const name = address(plain.slice(match.index));
    if (!name || name === "all" || name.startsWith("#")) continue;
    if (group(s, name).includes(target)) return true;
  }
  return false;
}

export function pending(s: State, m: Member, after = 0) {
  const recovery = !!m.error && m.name !== "coordinator";
  const manager = recovery && m.owner ? reportTo(s, m).name : undefined;
  return firstAfter(s.posts, Math.max(m.waitSince, m.nudged, m.lastRead, after), (p) => {
    if (p.agent === m.name || m.seen.includes(p.seq)) return false;
    // A failed worker waits for a direct recovery mention from its manager or coordinator
    // instead of spinning on broadcasts, peer traffic, or other workers' [blocked] posts.
    if (recovery) return (p.agent === "coordinator" || p.agent === manager) && mentionsDirectly(s, p, m);
    return p.mentions.includes(m.name) || (!m.mentionsOnly && p.visible.includes(m.name));
  });
}

// A later page must not skip an earlier unread mention. Remember holes until they close.
export function markSeen(s: State, m: Member, page: Post[]) {
  const seen = new Set([...m.seen, ...page.map((p) => p.seq)]);
  let end = m.lastRead;
  for (const seq of seen) end = Math.max(end, seq);
  for (let seq = m.lastRead + 1; seq <= end; seq++) {
    const p = s.posts.at(seq - 1);
    if (!p) break;
    if (
      !seen.has(seq) &&
      p.agent !== m.name &&
      (p.mentions.includes(m.name) || (!m.mentionsOnly && p.seq > m.waitSince && p.visible.includes(m.name)))
    )
      break;
    m.lastRead = seq;
  }
  m.seen = [...seen].filter((seq) => seq > m.lastRead);
}

export function killWorkers(s: State, actor: Member, name?: string) {
  if (!name && actor.name !== "coordinator") throw new Error("Only the coordinator may kill all workers.");
  const targets = name ? group(s, name) : s.members.filter((m) => m !== actor);
  if (name && !targets.length) throw new Error("No such worker.");
  for (const target of targets) {
    if (target.name === "coordinator") throw new Error("Cannot kill the coordinator.");
    if (actor.name !== "coordinator" && target.owner !== actor.name) throw new Error("Not your worker.");
  }
  for (const target of targets) {
    target.status = "killed";
    delete target.inFlight;
    delete target.retryAfter;
  }
  return targets;
}

export function roster(s: State) {
  return s.members.map(
    ({
      name,
      owner,
      model,
      status,
      channels,
      lastRead,
      waitSince,
      mentionsOnly,
      cwd,
      workspace,
      files,
      isolated,
      allowChecks,
      checks,
      error,
      inFlight,
    }) => ({
      name,
      owner,
      model,
      status,
      channels,
      last_read_seq: lastRead,
      wait_since: waitSince,
      mentions_only: mentionsOnly,
      workspace: workspace ?? (isolated ? "share" : "inherit"),
      isolated: Boolean(isolated),
      cwd,
      files: files ?? [],
      allow_checks: allowChecks ? true : undefined,
      checks: checks?.length ? checks : undefined,
      interrupted_post: status === "stopped" ? inFlight : undefined,
      error,
    }),
  );
}

const READ_BOARD_MAX_BYTES = 40_000;

function previewText(text: string, max = 120) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export function readBoard(s: State, actor: Member, input: Record<string, unknown>, only?: (p: Post) => boolean) {
  if (input.status === true) return roster(s);
  const seqs = input.seqs;
  const channel = input.channel;
  const indexMode = input.index === true;
  if (!seqs && channel && channel !== "*") channelRow(s, String(channel));
  const limit = Math.min(100, Math.max(1, Number(input.limit ?? 20)));
  const latest = !seqs && input.since === undefined;
  const selected: Post[] = [];
  const emitted: Record<string, unknown>[] = [];
  const remaining: number[] = [];
  let size = 0;
  let truncated = false;
  const format = (item: Post): Record<string, unknown> => {
    if (indexMode) {
      return {
        seq: item.seq,
        agent: item.agent,
        time: item.time,
        ...(item.channel !== "main" ? { channel: item.channel } : {}),
        bytes: Buffer.byteLength(item.text),
        preview: previewText(item.text),
      };
    }
    const { visible: _, ...rest } = item;
    return rest;
  };
  const consider = (item: Post) => {
    const visibleInOutput = !only || only(item);
    if (truncated) {
      if (visibleInOutput) remaining.push(item.seq);
      return;
    }
    if (!visibleInOutput) {
      selected.push(item);
      return;
    }
    const formatted = format(item);
    const bytes = Buffer.byteLength(JSON.stringify(formatted));
    if (emitted.length > 0 && size + bytes > READ_BOARD_MAX_BYTES) {
      truncated = true;
      remaining.push(item.seq);
      return;
    }
    size += bytes;
    selected.push(item);
    emitted.push(formatted);
  };
  if (Array.isArray(seqs)) {
    for (const seq of [...new Set<number>(seqs)].sort((a, b) => a - b)) {
      if (!Number.isSafeInteger(seq) || seq < 1) continue;
      const item = s.posts.at(seq - 1);
      if (item) consider(item);
    }
  } else {
    const start = latest ? s.posts.length - 1 : Math.max(0, Number(input.since));
    let matched = 0;
    for (let i = start; i >= 0 && i < s.posts.length && matched < limit; i += latest ? -1 : 1) {
      const item = s.posts.at(i);
      if (!item || !(channel === "*" || (channel ? item.channel === channel : item.visible.includes(actor.name))))
        continue;
      matched++;
      consider(item);
    }
  }
  if (latest) {
    selected.reverse();
    emitted.reverse();
    remaining.reverse();
  }
  if (!indexMode) markSeen(s, actor, selected);
  const missed = firstAfter(
    s.posts,
    actor.lastRead,
    (p) => p.mentions.includes(actor.name) && !actor.seen.includes(p.seq),
  );
  return {
    head: s.posts.length,
    last_read_seq: actor.lastRead,
    unread_mention: missed?.seq,
    truncated,
    ...(remaining.length ? { remaining_seqs: remaining } : {}),
    messages: emitted,
  };
}

export function park(s: State, m: Member, input: Record<string, unknown>) {
  const since = input.since === undefined ? Math.max(m.lastRead, m.waitSince) : Number(input.since);
  if (!Number.isSafeInteger(since) || since < 0 || since > s.posts.length) throw new Error("Invalid board sequence.");
  m.mentionsOnly = input.mentions_only !== false;
  const missed = firstAfter(s.posts, m.lastRead, (p) => p.mentions.includes(m.name) && !m.seen.includes(p.seq), since);
  m.waitSince = missed ? missed.seq - 1 : since;
  return { waiting: true, since: m.waitSince };
}

// The board and member cursors change together, including when two local Pi sessions join.
export class MissingBoard extends Error {}

export class Board {
  private db: DatabaseSync;
  readonly id: string;
  constructor(id: string, initial?: State) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid local board ID.");
    this.id = id;
    const dir = join(hiveRoot(), "boards");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "boards.sqlite"));
    try {
      this.db.exec(`PRAGMA busy_timeout=2000;
        CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS board_posts (board TEXT,seq INTEGER,body TEXT NOT NULL, PRIMARY KEY(board,seq)) WITHOUT ROWID`);
      if (initial) this.db.prepare("INSERT INTO boards VALUES (?,?)").run(id, JSON.stringify(initial));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  snapshot() {
    const row = this.db.prepare("SELECT state FROM boards WHERE id=?").get(this.id);
    if (!row) throw new MissingBoard("Local board not found.");
    // Earlier boards stored posts inline. Move them on their first committed change.
    const {
      head = 0,
      posts,
      ...state
    } = JSON.parse(String(row.state)) as Omit<State, "posts"> & { head?: number; posts?: Post[] };
    return { ...state, posts: new Feed(this.db, this.id, head, posts) };
  }

  read() {
    const { posts, ...state } = this.snapshot();
    return { ...state, posts: Array.from({ length: posts.length }, (_, index) => posts.at(index) as Post) };
  }

  change<T>(fn: (s: State) => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const s = this.snapshot();
      const result = fn(s);
      const { posts, ...metadata } = s;
      posts.commit();
      this.db
        .prepare("UPDATE boards SET state=? WHERE id=?")
        .run(JSON.stringify({ ...metadata, head: posts.length }), this.id);
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  forbidShell() {
    this.change((s) => {
      s.shellForbidden = true;
    });
  }

  close() {
    this.db.close();
  }
}
