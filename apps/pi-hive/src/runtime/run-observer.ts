import type { ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";

export type RunMode = "boost" | "teamwork";
export type RunStatus = "running" | "completed" | "failed" | "aborted";
export type WorkerState = "working" | "waiting" | "done" | "failed" | "killed";

export interface WorkerUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost?: number;
}

export interface WorkerSnapshot {
  readonly id: string;
  readonly role: string;
  readonly label: string;
  readonly parentId?: string;
  readonly predecessorId?: string;
  readonly model: string;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly state: WorkerState;
  readonly currentTool?: string;
  readonly activity?: string;
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage: Readonly<WorkerUsage>;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly sessionFile?: string;
  readonly forked?: boolean;
  readonly error?: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly turnStartedAt?: number;
  readonly taskSummary?: string;
  readonly liveKind?: "thinking" | "text" | "toolcall" | "tool_output";
  readonly liveText?: string;
  readonly liveTool?: string;
}

export interface RunSnapshot {
  readonly id: string;
  readonly toolCallId: string;
  readonly mode: RunMode;
  readonly route: string;
  readonly task: string;
  readonly dir: string;
  readonly cwd: string;
  readonly status: RunStatus;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly finishedAt?: number;
  readonly summary?: string;
  readonly error?: string;
  readonly workers: readonly WorkerSnapshot[];
}

export interface PersistedRunSummary {
  readonly version: 1;
  readonly id: string;
  readonly toolCallId: string;
  readonly mode: RunMode;
  readonly route: string;
  readonly task: string;
  readonly dir: string;
  readonly cwd: string;
  readonly status: Exclude<RunStatus, "running">;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly summary?: string;
  readonly error?: string;
  readonly workers: readonly WorkerSnapshot[];
}

export type WorkerLifecycleEvent =
  | { type: "started"; taskSummary?: string }
  | { type: "turn_start"; turn: number }
  | { type: "heartbeat"; message: string }
  | {
      type: "stream";
      kind: "thinking" | "text" | "toolcall" | "tool_output";
      tool?: string;
      text?: string;
      bytes?: number;
      lines?: number;
    }
  | { type: "usage"; usage: Usage; turn: number }
  | { type: "tool_start"; tool: string; argsSummary?: string }
  | { type: "tool_end"; tool: string; isError: boolean; error?: string }
  | { type: "finished"; state?: "waiting" | "done" }
  | { type: "failed"; aborted: boolean; error?: string };

export interface WorkerRegistration {
  id: string;
  role: string;
  label?: string;
  parentId?: string;
  predecessorId?: string;
  model: string;
  thinkingLevel?: ModelThinkingLevel;
  cwd: string;
  sessionDir: string;
  sessionFile?: string;
  forked?: boolean;
}

export interface RunObserver {
  onRoute?(route: string): void;
  onWorkerCreated(worker: WorkerRegistration): void;
  onWorkerEvent(workerId: string, event: WorkerLifecycleEvent): void;
  onWorkerState?(workerId: string, state: WorkerState, error?: string): void;
}
