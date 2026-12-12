import { randomUUID } from "node:crypto";
import type {
    ExtensionContext,
    ToolCallEvent,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createAction } from "../action-identity.js";
import type { ApprovalManager } from "../approvals/manager.js";
import type { AuditLog } from "../audit.js";
import { canonicalJson, digest } from "../canonical-json.js";
import {
    type GuardAction,
    GuardError,
    type Json,
    TOOL_NAMES,
} from "../contracts.js";
import { decision } from "../policy/engine.js";
import { canonicalPath } from "../policy/paths.js";
import type { ReviewContextStore } from "../review/context.js";
import { observeToolUserInput } from "../review/user-input.js";
import type { ActionAdmission } from "./admission.js";
import type { GuardBinding } from "./binding.js";
import {
    type ExternalToolCall,
    type ExternalToolIdentity,
    externalPolicy,
} from "./external.js";

type ToolSchema = ToolDefinition["parameters"];

/** Reviews calls to tools that other extensions register, and tracks their registrations. */
export class ExternalToolReview {
    private externalTools = new Map<
        string,
        { token: string; isEnabled: boolean }
    >();
    /** Calls `reviewExternalCall` admitted that Pi is running, by tool call ID. */
    private reviewedCalls = new Map<string, GuardAction>();
    constructor(
        private readonly binding: GuardBinding,
        private readonly reviewContext: ReviewContextStore,
        private readonly approvals: ApprovalManager,
        private readonly admission: ActionAdmission,
        private readonly audit: AuditLog,
    ) {}
    /** Admitted calls belong to the session that admitted them. */
    forgetCalls(): void {
        this.reviewedCalls.clear();
    }
    close(): void {
        this.externalTools.clear();
        this.reviewedCalls.clear();
    }
    isExternalTool(name: string): boolean {
        return this.externalTools.get(name)?.isEnabled === true;
    }
    wrapExternalTool<TParameters extends ToolSchema, TDetails, TState>(
        definition: ToolDefinition<TParameters, TDetails, TState>,
        identify: () => ExternalToolIdentity,
    ): ToolDefinition<TParameters, TDetails, TState> {
        if (
            TOOL_NAMES.includes(definition.name as never) ||
            definition.name === "codemode"
        )
            throw new GuardError(
                "RESERVED_TOOL",
                "An external adapter cannot replace guarded local tools",
            );
        const token = randomUUID(),
            execute = definition.execute;
        this.externalTools.set(definition.name, {
            token,
            isEnabled: definition.exposure !== "hidden",
        });
        const schema = JSON.parse(
            JSON.stringify({
                parameters: definition.parameters,
                description: definition.description,
                annotations: definition.annotations ?? {},
                ...(definition.namespace
                    ? { namespace: definition.namespace }
                    : {}),
            }),
        ) as Json;
        return {
            ...definition,
            execute: async (
                toolCallId,
                params,
                callerSignal,
                onUpdate,
                context,
            ) => {
                this.binding.assertReady();
                if (!this.binding.settings.isEnabled)
                    return execute.call(
                        definition,
                        toolCallId,
                        params,
                        callerSignal,
                        onUpdate,
                        context,
                    );
                const lifetime = new AbortController();
                const signal = AbortSignal.any([
                    lifetime.signal,
                    this.binding.signal,
                    this.approvals.lifecycle.signal,
                    ...(callerSignal ? [callerSignal] : []),
                ]);
                signal.throwIfAborted();
                const args = JSON.parse(canonicalJson(params ?? {})) as Record<
                    string,
                    Json
                >;
                const identity = JSON.parse(
                    JSON.stringify(identify()),
                ) as ExternalToolIdentity;
                const identityDigest = digest(identity);
                const { action, admit } = await this.bindExternalCall({
                    toolCallId,
                    tool: definition.name,
                    args,
                    call: { identity, schema },
                    isCurrent: () =>
                        this.externalTools.get(definition.name)?.token ===
                            token &&
                        this.isExternalTool(definition.name) &&
                        digest(JSON.parse(JSON.stringify(identify()))) ===
                            identityDigest,
                    context,
                    signal,
                });
                try {
                    await admit();
                    const result = await execute.call(
                        definition,
                        toolCallId,
                        args as typeof params,
                        signal,
                        onUpdate,
                        observeToolUserInput(
                            context,
                            action,
                            this.reviewContext,
                            signal,
                        ),
                    );
                    await this.audit.record(action, "execution", "settled");
                    return result;
                } catch (error) {
                    await this.audit.record(action, "execution", "failed");
                    throw error;
                } finally {
                    lifetime.abort();
                    this.binding.completeCall(toolCallId);
                }
            },
        };
    }
    /**
     * Reviews a call to an external tool that another extension registered, such as an MCP tool,
     * from Pi's `tool_call` hook; denial throws so the hook can block the call. Pi then runs the
     * tool itself, so `tool_call` handlers that run after this one can still change its input.
     */
    async reviewExternalCall(
        event: ToolCallEvent,
        describe: () => ExternalToolCall | undefined,
        context: ExtensionContext,
    ): Promise<void> {
        this.binding.assertReady();
        // Adapted tools are reviewed in their own execute wrapper.
        if (
            !this.binding.settings.isEnabled ||
            this.externalTools.has(event.toolName)
        )
            return;
        const call = describe();
        if (!call) return;
        const callDigest = digest(call);
        const lifetime = new AbortController();
        const signal = AbortSignal.any([
            lifetime.signal,
            this.binding.signal,
            this.approvals.lifecycle.signal,
            ...(context.signal ? [context.signal] : []),
        ]);
        try {
            signal.throwIfAborted();
            const args = JSON.parse(canonicalJson(event.input ?? {})) as Record<
                string,
                Json
            >;
            const { action, admit } = await this.bindExternalCall({
                toolCallId: event.toolCallId,
                tool: event.toolName,
                args,
                call,
                isCurrent: () => {
                    const current = describe();
                    return (
                        current !== undefined && digest(current) === callDigest
                    );
                },
                context,
                signal,
            });
            try {
                await admit();
            } catch (error) {
                await this.audit.record(action, "execution", "failed");
                throw error;
            }
            this.reviewedCalls.set(event.toolCallId, action);
        } finally {
            lifetime.abort();
        }
    }
    /** Records how an external call that `reviewExternalCall` admitted ended. */
    async completeExternalCall(
        toolCallId: string,
        isError: boolean,
    ): Promise<void> {
        const action = this.reviewedCalls.get(toolCallId);
        if (!action) return;
        this.reviewedCalls.delete(toolCallId);
        await this.audit.record(
            action,
            "execution",
            isError ? "failed" : "settled",
        );
    }
    /** Binds one external call to the current registration, session, context and policy. */
    private async bindExternalCall(input: {
        toolCallId: string;
        tool: string;
        args: Record<string, Json>;
        call: ExternalToolCall;
        isCurrent: () => boolean;
        context: ExtensionContext;
        signal: AbortSignal;
    }): Promise<{ action: GuardAction; admit: () => Promise<void> }> {
        const { args, context, signal } = input,
            identity = input.call.identity;
        const cwd = await canonicalPath(context.cwd, context.cwd);
        const action = createAction(
            {
                toolCallId: input.toolCallId,
                tool: input.tool,
                args: {
                    arguments: args,
                    externalTool: JSON.parse(JSON.stringify(identity)),
                    schema: input.call.schema,
                    ...(identity.connectedAccountEmail
                        ? {
                              connected_account_email:
                                  identity.connectedAccountEmail,
                          }
                        : {}),
                },
                cwd,
                source: this.binding.sourceOf(input.toolCallId),
                sessionId: context.sessionManager.getSessionId(),
                policyRevision: this.binding.policy.revision,
            },
            this.binding.policy.profile,
        );
        const authorizationVersion = this.reviewContext.scopeVersion,
            turn = this.reviewContext.turnIdentity;
        const checkCurrent = async () => {
            this.binding.assertReady();
            signal.throwIfAborted();
            if (!input.isCurrent())
                throw new GuardError(
                    "STALE_EXTERNAL_TOOL",
                    "External registration changed; a fresh action must be reviewed",
                );
            if (
                this.reviewContext.scopeVersion !== authorizationVersion ||
                this.reviewContext.turnIdentity !== turn ||
                this.binding.sessionId !== action.sessionId ||
                this.binding.policy.revision !== action.policyRevision ||
                (await canonicalPath(context.cwd, context.cwd)) !== cwd
            )
                throw new GuardError(
                    "STALE_APPROVAL",
                    "External execution context changed after admission",
                );
            signal.throwIfAborted();
        };
        return {
            action,
            admit: async () => {
                await checkCurrent();
                const admission = await this.admission.request(
                    action,
                    this.binding.isFullAccess
                        ? decision(
                              action,
                              "allow",
                              "Full Access permits this action",
                          )
                        : externalPolicy(
                              action,
                              identity,
                              this.binding.settings,
                          ),
                    context,
                    signal,
                    "",
                    identity.packageApproval,
                    // Like Codex, a session approval of an MCP tool stays with the conversation.
                    identity.kind === "mcp",
                );
                if (!admission.isAllowed)
                    throw this.admission.denied(admission, args);
                await checkCurrent();
            },
        };
    }
}
