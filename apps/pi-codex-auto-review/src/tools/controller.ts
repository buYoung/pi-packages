import type { Redactor } from "@buyong/redact";
import type {
    BashOperations,
    BashToolOptions,
    ExtensionContext,
    PowerShellToolOptions,
    ReadToolOptions,
    ToolCallEvent,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ApprovalManager } from "../approvals/manager.js";
import type { AuditLog } from "../audit.js";
import { canonicalJson, digest } from "../canonical-json.js";
import {
    type ActionSource,
    type GuardAction,
    GuardError,
    type PermissionProfile,
    type ReviewContextItem,
} from "../contracts.js";
import { PolicyEngine } from "../policy/engine.js";
import { canonicalPath } from "../policy/paths.js";
import type { GuardSettings } from "../policy/settings.js";
import { ReviewContextStore } from "../review/context.js";
import { reviewPolicy } from "../review/policy.js";
import { reviewRedactor } from "../review/redaction.js";
import type { ReviewProvider } from "../review/reviewer.js";
import { ActionAdmission } from "./admission.js";
import type { GuardBinding } from "./binding.js";
import { LocalToolExecution } from "./execution.js";
import type { ToolExecutor } from "./executor.js";
import type { ExternalToolCall, ExternalToolIdentity } from "./external.js";
import { ExternalToolReview } from "./external-calls.js";

type ToolSchema = ToolDefinition["parameters"];

/**
 * Binds the guard to one Pi session and one settings revision, and serves Pi hooks and
 * commands through its admission, local execution and external review collaborators.
 */
export class GuardController {
    private currentPolicy: PolicyEngine;
    get policy(): PolicyEngine {
        return this.currentPolicy;
    }
    readonly approvals: ApprovalManager;
    private sources = new Map<string, ActionSource>();
    private stopped = new AbortController();
    private sessionId = "not-started";
    private isReady = false;
    readonly reviewContext: ReviewContextStore;
    private settingsUpdates: Promise<void> = Promise.resolve();
    /** Codex Full Access: applies until Pi exits or another approval mode is chosen; never saved. */
    private isFullAccessEnabled = false;
    private readonly admission: ActionAdmission;
    private readonly execution: LocalToolExecution;
    private readonly external: ExternalToolReview;
    constructor(
        readonly options: {
            profile: PermissionProfile;
            settings: GuardSettings;
            executor: ToolExecutor;
            approvals: ApprovalManager;
            audit: AuditLog;
            provider?: ReviewProvider;
            shellPath?: string;
            persistContext?: (item: ReviewContextItem) => void;
        },
    ) {
        this.reviewContext = new ReviewContextStore(
            options.persistContext,
            () => this.reviewRedactor,
        );
        this.currentPolicy = new PolicyEngine(
            options.settings,
            options.profile,
            reviewPolicy(options.settings.reviewPolicy).digest,
        );
        this.approvals = options.approvals;
        const controller = this;
        const binding: GuardBinding = {
            get policy() {
                return controller.currentPolicy;
            },
            get settings() {
                return controller.options.settings;
            },
            get shellPath() {
                return controller.options.shellPath;
            },
            get sessionId() {
                return controller.sessionId;
            },
            get signal() {
                return controller.stopped.signal;
            },
            get isFullAccess() {
                return controller.isFullAccessEnabled;
            },
            assertReady: () => this.assertReady(),
            sourceOf: (toolCallId) => this.sources.get(toolCallId) ?? "model",
            completeCall: (toolCallId) => this.completeCall(toolCallId),
        };
        this.admission = new ActionAdmission(
            binding,
            this.reviewContext,
            options.approvals,
            options.executor,
            options.provider,
        );
        this.execution = new LocalToolExecution(
            binding,
            this.reviewContext,
            options.approvals,
            this.admission,
            options.executor,
            options.audit,
        );
        this.external = new ExternalToolReview(
            binding,
            this.reviewContext,
            options.approvals,
            this.admission,
            options.audit,
        );
    }
    /** Masks reviewer-bound evidence with the current redaction settings. */
    get reviewRedactor(): Redactor {
        return reviewRedactor(this.options.settings.redaction);
    }
    async initialize(cwd: string): Promise<void> {
        await this.policy.initialize(cwd);
        await this.approvals.initialize();
        this.isReady = true;
    }
    async updateSettings(
        select: (current: GuardSettings) => GuardSettings,
        cwd: string,
        persist: (settings: GuardSettings) => Promise<void>,
    ): Promise<void> {
        const task = this.settingsUpdates.then(async () => {
            this.assertReady();
            const settings = select(this.options.settings);
            if (
                canonicalJson(settings) === canonicalJson(this.options.settings)
            )
                return;
            const policy = new PolicyEngine(
                settings,
                this.options.profile,
                reviewPolicy(settings.reviewPolicy).digest,
            );
            await policy.initialize(cwd);
            this.assertReady();
            await persist(settings);
            this.stopped.abort(
                new GuardError("SETTINGS_CHANGED", "Approval settings changed"),
            );
            this.stopped = new AbortController();
            this.approvals.invalidate();
            this.admission.reset();
            this.options.settings = settings;
            Object.assign(this.approvals.options, {
                approvalsReviewer: settings.approvalsReviewer,
                approvalPolicy: settings.approvalPolicy,
                reviewTimeoutMs: settings.reviewTimeoutMs,
                approvalTimeoutMs: settings.approvalTimeoutMs,
            });
            this.currentPolicy = policy;
        });
        this.settingsUpdates = task.catch(() => {});
        await task;
    }
    get isFullAccess(): boolean {
        return this.isFullAccessEnabled;
    }
    setFullAccess(isEnabled: boolean): void {
        this.assertReady();
        this.isFullAccessEnabled = isEnabled;
    }
    assertReady(): void {
        if (!this.isReady || this.stopped.signal.aborted)
            throw new GuardError(
                "GUARD_NOT_READY",
                "Guard is not ready for execution",
            );
    }
    isBoundToSession(sessionId: string): boolean {
        return this.sessionId === sessionId && !this.stopped.signal.aborted;
    }
    reset(
        sessionId: string,
        manager?: ExtensionContext["sessionManager"],
    ): void {
        this.stopped.abort(
            new GuardError("SESSION_CHANGED", "Session changed"),
        );
        this.stopped = new AbortController();
        this.sessionId = sessionId;
        this.reviewContext.reset(sessionId, manager);
        this.approvals.reset(sessionId);
        this.sources.clear();
        this.external.forgetCalls();
        this.admission.reset();
    }
    startTurn(context?: ExtensionContext): void {
        this.reviewContext.startTurn();
        this.reviewContext.finalizeInstructions();
        if (context?.getSystemPrompt)
            this.reviewContext.mainPrompt(context.getSystemPrompt());
        this.approvals.lifecycle.startTurn();
        this.admission.startTurn();
    }
    async authorizeRetry(id: string, context: ExtensionContext) {
        this.assertReady();
        const denial = this.approvals.lifecycle.authorizeRetry(id, {
            sessionId: context.sessionManager.getSessionId(),
            contextId: this.reviewContext.identity,
            cwd: await canonicalPath(context.cwd, context.cwd),
            policyRevision: this.policy.revision,
            permissionDigest: digest(this.policy.profile),
        });
        const args =
            this.admission.takeRetryArguments(id) ?? denial.action.args;
        return { denial, args };
    }
    async retryUserBash(
        action: GuardAction,
        context: ExtensionContext,
    ): Promise<void> {
        await this.execution.retryUserBash(action, context);
    }
    authorizeUser(text: string): void {
        this.reviewContext.authorize(text);
        this.approvals.lifecycle.invalidateRetries();
    }
    noteCall(event: ToolCallEvent): void {
        this.sources.set(
            event.toolCallId,
            event.parentToolCallId ? "nested" : "model",
        );
        const callIdentity = this.reviewContext.callIdentity(event.toolCallId);
        this.reviewContext.toolCall(
            {
                tool: event.toolName,
                toolCallId: event.toolCallId,
                callIdentity,
                args: JSON.parse(canonicalJson(event.input)),
                ...(event.parentToolCallId
                    ? {
                          parentToolCallId: event.parentToolCallId,
                          parentCallIdentity: this.reviewContext.callIdentity(
                              event.parentToolCallId,
                          ),
                      }
                    : {}),
            },
            callIdentity,
        );
    }
    completeCall(toolCallId: string): void {
        this.sources.delete(toolCallId);
    }
    async close(): Promise<void> {
        this.isReady = false;
        this.stopped.abort();
        this.approvals.reset();
        this.external.close();
        await this.options.executor.close();
        await this.settingsUpdates;
        await this.approvals.close();
    }
    isExternalTool(name: string): boolean {
        return this.external.isExternalTool(name);
    }
    wrapExternalTool<TParameters extends ToolSchema, TDetails, TState>(
        definition: ToolDefinition<TParameters, TDetails, TState>,
        identify: () => ExternalToolIdentity,
    ): ToolDefinition<TParameters, TDetails, TState> {
        return this.external.wrapExternalTool(definition, identify);
    }
    /**
     * Reviews a call to an external tool that another extension registered, such as an MCP tool,
     * from Pi's `tool_call` hook; denial throws so the hook can block the call.
     */
    async reviewExternalCall(
        event: ToolCallEvent,
        describe: () => ExternalToolCall | undefined,
        context: ExtensionContext,
    ): Promise<void> {
        await this.external.reviewExternalCall(event, describe, context);
    }
    /** Records how an external call that `reviewExternalCall` admitted ended. */
    async completeExternalCall(
        toolCallId: string,
        isError: boolean,
    ): Promise<void> {
        await this.external.completeExternalCall(toolCallId, isError);
    }
    wrapTool<
        TParameters extends ToolSchema & {
            properties: Record<string, ToolSchema>;
        },
        TDetails,
        TState,
    >(
        definition: ToolDefinition<TParameters, TDetails, TState>,
        toolOptions?: ReadToolOptions | BashToolOptions | PowerShellToolOptions,
    ): ToolDefinition<TParameters, TDetails, TState> {
        return this.execution.wrapTool(definition, toolOptions);
    }
    userBashOperations(
        context: ExtensionContext,
        trustedCommand?: string,
    ): BashOperations {
        return this.execution.userBashOperations(context, trustedCommand);
    }
    isGuardedOperations(operations: BashOperations): boolean {
        return this.execution.isGuardedOperations(operations);
    }
}
