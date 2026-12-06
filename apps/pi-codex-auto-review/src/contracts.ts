import type { ReadToolOptions } from "@earendil-works/pi-coding-agent";

export type Json =
    | null
    | boolean
    | number
    | string
    | Json[]
    | { [key: string]: Json };
export type DecisionKind = "allow" | "ask" | "deny";
export type ActionSource = "model" | "nested" | "user-bash" | "extension";
export type ToolName =
    | "bash"
    | "powershell"
    | "read"
    | "edit"
    | "write"
    | "grep"
    | "find"
    | "ls";
export const TOOL_NAMES: readonly ToolName[] = Object.freeze([
    "bash",
    "powershell",
    "read",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
]);

export interface PermissionProfile {
    readonly mode: "read-only" | "workspace-write";
    readonly readRoots: readonly string[];
    readonly writeRoots: readonly string[];
    readonly denyRead: readonly string[];
    readonly denyWrite: readonly string[];
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
    /** Base sandbox metadata protection; unlike denyWrite, eligible exact actions may request review. */
    readonly readOnlyPaths?: readonly string[];
}
export interface PermissionDelta {
    readonly readPaths: readonly string[];
    readonly writePaths: readonly string[];
    readonly domains: readonly string[];
}
export const EMPTY_DELTA: PermissionDelta = Object.freeze({
    readPaths: Object.freeze([]),
    writePaths: Object.freeze([]),
    domains: Object.freeze([]),
});

export interface GuardAction {
    readonly schemaVersion: 1;
    readonly toolCallId: string;
    readonly tool: string;
    readonly source: ActionSource;
    readonly args: Readonly<Record<string, Json>>;
    readonly cwd: string;
    readonly sessionId: string;
    readonly policyRevision: string;
    readonly permissionDigest: string;
    readonly digest: string;
}
export interface PolicyDecision {
    readonly kind: DecisionKind;
    readonly reason: string;
    readonly actionDigest: string;
    readonly delta: PermissionDelta;
    readonly isHardDeny: boolean;
    readonly approvalCategory?: "sandbox" | "rules" | "mcp_elicitations";
    readonly requiresFreshReview?: boolean;
    readonly requiresUserInput?: boolean;
    readonly authority?: ExecutionAuthority;
    /**
     * Shell targets the policy could not bind to a canonical location (unknown shell
     * mapping, wildcards, provider or remote paths). They are reviewed but absent from
     * `delta`, so consumers must not read an empty delta as "no extra scope".
     */
    readonly unboundTargets?: readonly ("read" | "write")[];
}
export type ApprovalPolicy =
    | "on-request"
    | "never"
    | {
          readonly sandbox: boolean;
          readonly rules: boolean;
          readonly mcp_elicitations?: boolean;
      };
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type UserAuthorization = "unknown" | "low" | "medium" | "high";
/** Field names intentionally match the pinned Codex assessment wire format. */
export interface ReviewAssessment {
    readonly risk_level: RiskLevel;
    readonly user_authorization: UserAuthorization;
    readonly outcome: "allow" | "deny";
    readonly rationale: string;
}
export type ReviewTerminalState =
    | "approved"
    | "denied"
    | "timed-out"
    | "aborted"
    | "failed";
export interface ReviewContextItem {
    readonly id: string;
    readonly source:
        | "user"
        | "developer"
        | "agents"
        | "user-confirmation"
        | "assistant"
        | "tool-call"
        | "tool-result";
    readonly trust: "authorization" | "evidence";
    readonly content: Json;
    readonly isTruncated?: boolean;
}
export interface ReviewContext {
    readonly sessionId: string;
    readonly contextId: string;
    readonly turnId: string;
    readonly items: readonly ReviewContextItem[];
    readonly digest: string;
}
export interface ReviewBinding {
    readonly actionDigest: string;
    readonly contextDigest: string;
    readonly policyDigest: string;
}
export type ReviewResult = ReviewBinding &
    (
        | {
              readonly status: "approved" | "denied";
              readonly assessment: ReviewAssessment;
          }
        | {
              readonly status: "timed-out" | "aborted" | "failed";
              readonly failure:
                  | "timeout"
                  | "cancelled"
                  | "provider"
                  | "invalid-output"
                  | "investigation"
                  | "context";
              readonly reason: string;
          }
    );
export type ExecutionAuthority =
    | {
          readonly kind: "sandbox" | "scoped-permissions";
          readonly actionDigest: string;
      }
    | {
          readonly kind: "command-rule";
          readonly actionDigest: string;
          readonly ruleDigest: string;
      }
    | { readonly kind: "reviewed-command"; readonly actionDigest: string };
export interface RetryAuthorization {
    readonly id: string;
    readonly denialId: string;
    readonly actionIdentity: string;
    readonly sessionId: string;
    readonly contextId: string;
}
export interface RecentDenial {
    readonly id: string;
    readonly action: GuardAction;
    readonly contextId: string;
    readonly assessment: ReviewAssessment;
}
export interface Grant {
    readonly id: string;
    readonly scope: "once" | "session" | "persistent";
    readonly actionDigest: string;
    readonly ruleDigest: string;
    readonly sessionId: string;
    readonly policyRevision: string;
    readonly permissionDigest: string;
    readonly delta: PermissionDelta;
}
export interface ToolResult {
    content: (
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
    )[];
    details?: unknown;
    structuredContent?: Json;
    isError?: boolean;
}
export interface ExecutionOptions {
    readonly signal?: AbortSignal;
    /** Pi BashOperations timeout is in seconds. Review and UI deadlines use milliseconds. */
    readonly timeoutSeconds?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onData?: (data: Buffer) => void;
    readonly onUpdate?: (result: ToolResult) => void;
    /** Execute the original Pi definition after admission, in the same process. */
    readonly delegate?: (signal: AbortSignal) => Promise<Json>;
    readonly authority?: ExecutionAuthority;
}
export type WorkerJob =
    | {
          kind: "shell";
          /** Shell tools default to bash; PowerShell runs through Pi's PowerShell operations. */
          shell?: "bash" | "powershell";
          command: string;
          cwd: string;
          shellPath?: string;
          timeoutSeconds?: number;
          env?: NodeJS.ProcessEnv;
      }
    | {
          kind: "tool";
          tool: ToolName;
          args: Record<string, Json>;
          cwd: string;
          toolCallId: string;
          options?: Omit<ReadToolOptions, "operations">;
      }
    | {
          kind: "file";
          operation: "read" | "write" | "mkdir" | "access" | "stat" | "list";
          path: string;
          content?: string;
          cwd: string;
      };
export class GuardError extends Error {
    constructor(
        readonly code: string,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.name = "GuardError";
    }
}
