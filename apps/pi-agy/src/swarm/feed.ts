import type { DatabaseSync } from "node:sqlite";

export interface Post {
  seq: number;
  agent: string;
  text: string;
  channel: string;
  time: string;
  mentions: string[];
  visible: string[];
}

// A snapshot has a fixed head. Fetch at most one page at a time and stage appends
// until the board commits them together with its member cursors.
export class Feed {
  private db: DatabaseSync;
  private board: string;
  private head: number;
  private added: Post[];
  private page: Post[] = [];
  private start = -1;
  constructor(db: DatabaseSync, board: string, head: number, initial: Post[] = []) {
    this.db = db;
    this.board = board;
    this.head = head;
    this.added = initial;
  }

  get length() {
    return this.head + this.added.length;
  }

  at(index: number): Post | undefined {
    if (index < 0) index += this.length;
    if (index < 0 || index >= this.length) return;
    if (index >= this.head) return this.added[index - this.head];
    const start = Math.floor(index / 32) * 32;
    if (start !== this.start) {
      this.page = this.db
        .prepare("SELECT body FROM board_posts WHERE board=? AND seq>? AND seq<=? ORDER BY seq")
        .all(this.board, start, Math.min(this.head, start + 32))
        .map((row) => JSON.parse(String(row.body)) as Post);
      this.start = start;
    }
    const post = this.page[index - start];
    if (post?.seq !== index + 1) throw new Error("Missing swarm post.");
    return post;
  }

  push(post: Post) {
    if (post.seq !== this.length + 1) throw new Error("Invalid swarm sequence.");
    this.added.push(post);
  }

  commit() {
    if (!this.added.length) return;
    const insert = this.db.prepare("INSERT INTO board_posts (board, seq, body) VALUES (?,?,?)");
    for (const post of this.added) insert.run(this.board, post.seq, JSON.stringify(post));
  }
}

export interface Posts {
  readonly length: number;
  at(index: number): Post | undefined;
  push(post: Post): void;
}

export function firstAfter(posts: Posts, since: number, matches: (post: Post) => boolean, end = posts.length) {
  for (let i = since; i < end; i++) {
    const post = posts.at(i);
    if (post && matches(post)) return post;
  }
}
