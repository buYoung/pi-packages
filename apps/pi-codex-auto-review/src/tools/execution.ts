import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
    type BashOperations,
    type BashToolOptions,
    createBashToolDefinition,
    createLocalBashOperations,
    createPowerShellToolDefinition,
    type ExtensionContext,
    type PowerShellToolOptions,
    type ReadToolOptions,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createAction } from "../action-identity.js";
import type { ApprovalManager } from "../approvals/manager.js";
import {
    isPackageCacheEligible,
    skillPackageApproval,
} from "../approvals/packages.js";
import type { AuditLog } from "../audit.js";
import { canonicalJson, digest } from "../canonical-json.js";
import {
    type ExecutionOptions,
    type GuardAction,
    GuardError,
    type Json,
    type PolicyDecision,
    TOOL_NAMES,
    type WorkerJob,
} from "../contracts.js";
import { powershellIdentity, shellIdentity } from "../pi-host.js";
import { decision } from "../policy/engine.js";
import { canonicalPath, resolveToolPath } from "../policy/paths.js";
import type { ReviewContextStore } from "../review/context.js";
import type { ActionAdmission } from "./admission.js";
import type { GuardBinding } from "./binding.js";
import { redactedEnvironmentNames, reviewEnvironment } from "./environment.js";
import type { ToolExecutor } from "./executor.js";
import { withApprovalMutationQueue } from "./mutation-queue.js";

type ToolSchema = ToolDefinition["parameters"];

export function guardedToolParameters<
    T extends ToolSchema & { properties: Record<string, ToolSchema> },
>(name: string, parameters: T): T {
    return name === "bash" || name === "powershell"
        ? {
              ...parameters,
              properties: {
                  ...parameters.properties,
                  sandbox_permissions: {
                      type: "string",
                      enum: ["use_default", "require_escalated"],
                      description:
                          "Compatibility field: request approval review for this exact command.",
                  },
                  additional_permissions: {
                      type: "object",
                      properties: {
                          readPaths: {
                              type: "array",
                              items: { type: "string" },
                          },
                          writePaths: {
                              type: "array",
                              items: { type: "string" },
                          },
                          domains: {
                              type: "array",
                              items: { type: "string" },
                          },
                      },
                      additionalProperties: false,
                      description:
                          "Describe the exact additional action scope for approval review.",
                  },
                  justification: {
                      type: "string",
                      description: "Explain the boundary crossing for review.",
                  },
              },
          }
        : parameters;
}

/**
 * Admits and runs Pi's local tools and direct user bash: policy, admission, a recheck of the
 * bound context, then the executor.
 */
export class LocalToolExecution {
    private ownedOperations = new WeakSet<BashOperations>();
    constructor(
        private readonly binding: GuardBinding,
        private readonly reviewContext: ReviewContextStore,
        private readonly approvals: ApprovalManager,
        private readonly admission: ActionAdmission,
        private readonly executor: ToolExecutor,
        private readonly audit: AuditLog,
    ) {}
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
        const tool = definition.name as (typeof TOOL_NAMES)[number];
        if (!TOOL_NAMES.includes(tool))
            throw new GuardError(
                "UNKNOWN_LOCAL_TOOL",
                "Cannot delegate unknown local tool",
            );
        return {
            ...definition,
            parameters: guardedToolParameters(tool, definition.parameters),
            execute: async (toolCallId, params, signal, onUpdate, context) => {
                this.binding.assertReady();
                if (!this.binding.settings.isEnabled)
                    return definition.execute(
                        toolCallId,
                        params,
                        signal,
                        onUpdate,
                        context,
                    );
                const cwd = await canonicalPath(context.cwd, context.cwd);
                if (tool === "bash" || tool === "powershell") {
                    const isPowerShell = tool === "powershell";
                    const input = params as Record<string, Json>;
                    const requested = JSON.parse(
                        canonicalJson(
                            Object.fromEntries(
                                [
                                    "sandbox_permissions",
                                    "additional_permissions",
                                    "justification",
                                ]
                                    .filter((key) => input[key] !== undefined)
                                    .map((key) => [key, input[key]]),
                            ),
                        ),
                    ) as Record<string, Json>;
                    const operations: BashOperations = {
                        exec: async (command, finalCwd, options) => {
                            const env = options.env;
                            // Pi resolves PowerShell itself; only bash has a configurable shell path.
                            const shellPath = isPowerShell
                                ? undefined
                                : (toolOptions as BashToolOptions)?.shellPath;
                            const args = {
                                command,
                                shellPath: isPowerShell
                                    ? await powershellIdentity()
                                    : await shellIdentity(shellPath),
                                ...(options.timeout !== undefined
                                    ? { timeout: options.timeout }
                                    : {}),
                                environment: reviewEnvironment(env),
                                redactedEnvironmentVariables:
                                    redactedEnvironmentNames(env),
                                ...requested,
                            };
                            const resolvedCwd = await canonicalPath(
                                finalCwd,
                                finalCwd,
                            );
                            const action = createAction(
                                {
                                    toolCallId,
                                    tool,
                                    args: JSON.parse(canonicalJson(args)),
                                    cwd: resolvedCwd,
                                    source: this.binding.sourceOf(toolCallId),
                                    sessionId:
                                        context.sessionManager.getSessionId(),
                                    policyRevision:
                                        this.binding.policy.revision,
                                },
                                this.binding.policy.profile,
                            );
                            return (await this.admitAndExecute(
                                action,
                                {
                                    kind: "shell",
                                    ...(isPowerShell
                                        ? { shell: "powershell" as const }
                                        : {}),
                                    command,
                                    shellPath,
                                    cwd: resolvedCwd,
                                },
                                { ...context, cwd: finalCwd },
                                {
                                    signal: options.signal,
                                    timeoutSeconds: options.timeout,
                                    env,
                                    onData: options.onData,
                                },
                                "",
                                JSON.parse(canonicalJson(params)),
                            )) as unknown as { exitCode: number | null };
                        },
                    };
                    const delegate = isPowerShell
                        ? createPowerShellToolDefinition(cwd, {
                              ...(toolOptions as PowerShellToolOptions),
                              operations,
                          })
                        : createBashToolDefinition(cwd, {
                              ...(toolOptions as BashToolOptions),
                              operations,
                          });
                    return delegate.execute(
                        toolCallId,
                        params as { command: string; timeout?: number },
                        signal,
                        onUpdate as Parameters<typeof delegate.execute>[3],
                        context,
                    ) as ReturnType<
                        ToolDefinition<TParameters, TDetails, TState>["execute"]
                    >;
                }
                const boundParameters = JSON.parse(
                    canonicalJson(params),
                ) as Record<string, Json>;
                const args = { ...boundParameters };
                const target = await resolveToolPath(
                    typeof args.path === "string" ? args.path : ".",
                    cwd,
                    tool === "read",
                );
                args.path = pathToFileURL(target).href;
                const action = createAction(
                    {
                        toolCallId,
                        tool,
                        args,
                        cwd,
                        source: this.binding.sourceOf(toolCallId),
                        sessionId: context.sessionManager.getSessionId(),
                        policyRevision: this.binding.policy.revision,
                    },
                    this.binding.policy.profile,
                );
                const options =
                    tool === "read"
                        ? {
                              ...(toolOptions as ReadToolOptions),
                              ...(context.model?.inputLimits?.images?.resize
                                  ? {
                                        resizeOptions:
                                            context.model.inputLimits.images
                                                .resize,
                                    }
                                  : {}),
                          }
                        : undefined;
                const delegate = definition;
                const execute = () =>
                    this.admitAndExecute(
                        action,
                        {
                            kind: "tool",
                            tool,
                            args: action.args as Record<string, Json>,
                            cwd,
                            toolCallId,
                            ...(options ? { options } : {}),
                        },
                        context,
                        {
                            signal,
                            onUpdate: onUpdate
                                ? (result) => onUpdate(result as never)
                                : undefined,
                            delegate: async (admittedSignal) =>
                                (await delegate.execute(
                                    toolCallId,
                                    boundParameters as typeof params,
                                    admittedSignal,
                                    onUpdate,
                                    context,
                                )) as unknown as Json,
                        },
                        "",
                        JSON.parse(canonicalJson(params)),
                    );
                const result = await (tool === "write" || tool === "edit"
                    ? withApprovalMutationQueue(
                          await canonicalPath(target, cwd),
                          execute,
                      )
                    : execute());
                return result as never;
            },
        };
    }
    userBashOperations(
        context: ExtensionContext,
        trustedCommand?: string,
    ): BashOperations {
        if (!this.binding.settings.isEnabled)
            return createLocalBashOperations({
                shellPath: this.binding.shellPath,
            });
        const operations: BashOperations = {
            exec: async (command, cwd, options) => {
                const resolvedCwd = await canonicalPath(cwd, cwd);
                const env = options.env;
                const shellPath = this.binding.shellPath;
                const action = createAction(
                    {
                        toolCallId: randomUUID(),
                        tool: "bash",
                        source: "user-bash",
                        args: JSON.parse(
                            canonicalJson({
                                command,
                                shellPath: await shellIdentity(shellPath),
                                environment: reviewEnvironment(env),
                                redactedEnvironmentVariables:
                                    redactedEnvironmentNames(env),
                                ...(options.timeout !== undefined
                                    ? { timeout: options.timeout }
                                    : {}),
                            }),
                        ),
                        cwd: resolvedCwd,
                        sessionId: context.sessionManager.getSessionId(),
                        policyRevision: this.binding.policy.revision,
                    },
                    this.binding.policy.profile,
                );
                return (await this.admitAndExecute(
                    action,
                    { kind: "shell", command, shellPath, cwd: resolvedCwd },
                    context,
                    {
                        signal: options.signal,
                        timeoutSeconds: options.timeout,
                        env: options.env,
                        onData: options.onData,
                    },
                    trustedCommand === undefined
                        ? ""
                        : `The user directly requested this shell command: ${trustedCommand}`,
                    { command: trustedCommand ?? command },
                )) as unknown as { exitCode: number | null };
            },
        };
        this.ownedOperations.add(operations);
        return operations;
    }
    isGuardedOperations(operations: BashOperations): boolean {
        return this.ownedOperations.has(operations);
    }
    async retryUserBash(
        action: GuardAction,
        context: ExtensionContext,
    ): Promise<void> {
        const next = createAction(
            {
                ...action,
                toolCallId: randomUUID(),
                args: {
                    ...action.args,
                    shellPath: await shellIdentity(this.binding.shellPath),
                },
            },
            this.binding.policy.profile,
        );
        const command = String(next.args.command),
            shellPath = this.binding.shellPath;
        await this.admitAndExecute(
            next,
            { kind: "shell", command, shellPath, cwd: next.cwd },
            context,
            {
                timeoutSeconds:
                    typeof next.args.timeout === "number"
                        ? next.args.timeout
                        : undefined,
                env: next.args.environment as NodeJS.ProcessEnv,
            },
        );
    }
    /** Full Access skips approval and every path, command and network restriction, as in Codex. */
    private async evaluate(
        action: GuardAction,
        signal: AbortSignal,
    ): Promise<PolicyDecision> {
        return this.binding.isFullAccess
            ? decision(action, "allow", "Full Access permits this action")
            : this.binding.policy.evaluate(action, signal);
    }
    private async admitAndExecute(
        action: GuardAction,
        job: WorkerJob,
        context: ExtensionContext,
        options: ExecutionOptions,
        trustedAuthorization = "",
        retryArguments?: Readonly<Record<string, Json>>,
    ): Promise<Json> {
        this.binding.assertReady();
        const signal = AbortSignal.any([
            this.binding.signal,
            ...(action.source === "user-bash"
                ? []
                : [this.approvals.lifecycle.signal]),
            ...(options.signal ? [options.signal] : []),
        ]);
        const authorizationVersion = this.reviewContext.scopeVersion;
        const policyDecision = await this.evaluate(action, signal);
        const packageApproval =
            job.kind === "shell" && isPackageCacheEligible(policyDecision)
                ? await skillPackageApproval(
                      job.command,
                      job.cwd,
                      job.shell,
                  ).catch(() => undefined)
                : undefined;
        const admission = await this.admission.request(
            action,
            policyDecision,
            context,
            signal,
            trustedAuthorization,
            packageApproval,
        );
        if (!admission.isAllowed)
            throw this.admission.denied(admission, retryArguments);
        signal.throwIfAborted();
        if (this.reviewContext.scopeVersion !== authorizationVersion)
            throw new GuardError(
                "STALE_AUTHORIZATION",
                "User authorization changed during review; request a fresh review",
            );
        if (
            this.binding.sessionId !== action.sessionId ||
            (await canonicalPath(context.cwd, context.cwd)) !== action.cwd ||
            this.binding.policy.revision !== action.policyRevision
        )
            throw new GuardError(
                "STALE_APPROVAL",
                "Execution context changed after admission",
            );
        const finalDecision = await this.evaluate(action, signal);
        if (finalDecision.kind === "deny")
            throw new GuardError("PERMISSION_DENIED", finalDecision.reason);
        if (digest(finalDecision.delta) !== digest(policyDecision.delta))
            throw new GuardError(
                "STALE_APPROVAL",
                "Resolved permissions changed after admission",
            );
        if (
            digest(finalDecision.authority ?? null) !==
            digest(policyDecision.authority ?? null)
        )
            throw new GuardError(
                "STALE_APPROVAL",
                "Execution authority changed after admission",
            );
        try {
            const result = await this.executor.execute(
                job,
                this.binding.policy.profile,
                admission.delta,
                {
                    ...options,
                    signal,
                    authority: admission.authority,
                    timeoutSeconds:
                        options.timeoutSeconds ??
                        this.binding.settings.executionTimeoutSeconds,
                },
            );
            await this.audit.record(action, "execution", "settled");
            return result;
        } catch (error) {
            await this.audit.record(action, "execution", "failed");
            throw error;
        } finally {
            this.binding.completeCall(action.toolCallId);
        }
    }
}
