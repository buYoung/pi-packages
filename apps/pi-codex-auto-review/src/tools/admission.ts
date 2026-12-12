import type { Redactor } from "@buyong/redact";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
    Admission,
    ApprovalManager,
    ApprovalUI,
} from "../approvals/manager.js";
import type { PackageApproval } from "../approvals/packages.js";
import { redact } from "../audit.js";
import { canonicalJson, digest } from "../canonical-json.js";
import {
    type GuardAction,
    GuardError,
    type Json,
    type PolicyDecision,
} from "../contracts.js";
import { type ReviewContextStore, safeEvidence } from "../review/context.js";
import { LocalInvestigation } from "../review/investigation.js";
import { reviewFeedback } from "../review/lifecycle.js";
import { reviewRedactor } from "../review/redaction.js";
import {
    PiReviewProvider,
    type ReviewExecutionContext,
    type ReviewProvider,
} from "../review/reviewer.js";
import type { GuardBinding } from "./binding.js";
import type { ToolExecutor } from "./executor.js";

/**
 * Requests reviewer or user admission for prepared actions, shows the running reviews, and
 * keeps the arguments of denied calls for a later retry.
 */
export class ActionAdmission {
    private activeReviews = new Set<string>();
    private retryArguments = new Map<string, Readonly<Record<string, Json>>>();
    constructor(
        private readonly binding: GuardBinding,
        private readonly reviewContext: ReviewContextStore,
        private readonly approvals: ApprovalManager,
        private readonly executor: ToolExecutor,
        private readonly provider?: ReviewProvider,
    ) {}
    /** Masks reviewer-bound evidence with the current redaction settings. */
    private get reviewRedactor(): Redactor {
        return reviewRedactor(this.binding.settings.redaction);
    }
    /** A session or settings change forgets running reviews and retry arguments. */
    reset(): void {
        this.activeReviews.clear();
        this.retryArguments.clear();
    }
    /** A new turn starts without running reviews. */
    startTurn(): void {
        this.activeReviews.clear();
    }
    /** Returns and forgets the arguments a denied call used. */
    takeRetryArguments(
        denialId: string,
    ): Readonly<Record<string, Json>> | undefined {
        const args = this.retryArguments.get(denialId);
        this.retryArguments.delete(denialId);
        return args;
    }
    async request(
        action: GuardAction,
        policyDecision: PolicyDecision,
        context: ExtensionContext,
        signal: AbortSignal,
        trustedAuthorization = "",
        packageApproval?: PackageApproval,
        isConversationScoped = false,
    ) {
        this.reviewContext.refreshInstructions();
        if (context.getSystemPrompt)
            this.reviewContext.mainPrompt(context.getSystemPrompt());
        this.reviewContext.preparedAction(action);
        const executionContext: ReviewExecutionContext = {
            environmentId: "local",
            platform: process.platform,
            architecture: process.arch,
            osIsolation: false,
            permissionProfile: this.binding.policy.profile,
            approvalPolicy: this.binding.settings.approvalPolicy,
            approvalsReviewer: this.binding.settings.approvalsReviewer,
        };
        let reviewContext =
            policyDecision.kind === "ask"
                ? this.reviewContext.snapshot(
                      this.binding.settings.reviewContextChars,
                      canonicalJson({
                          action,
                          delta: policyDecision.delta,
                          executionContext,
                          policyReason: policyDecision.reason,
                      }).length + 1000,
                  )
                : undefined;
        if (reviewContext && trustedAuthorization) {
            const { digest: previousDigest, ...fields } = reviewContext;
            const data = {
                ...fields,
                items: [
                    ...reviewContext.items,
                    {
                        id: "direct-user-bash",
                        source: "user" as const,
                        trust: "authorization" as const,
                        content: safeEvidence(
                            trustedAuthorization,
                            this.reviewRedactor,
                        ),
                    },
                ],
            };
            reviewContext = { ...data, digest: digest(data) };
        }
        const turnIdentity = this.reviewContext.turnIdentity;
        return this.approvals.admit(action, policyDecision, {
            provider:
                this.provider ??
                new PiReviewProvider(
                    context,
                    this.binding.settings,
                    new LocalInvestigation(
                        this.executor,
                        this.binding.policy.profile,
                        action.cwd,
                        this.reviewRedactor,
                    ),
                ),
            ui: this.ui(
                context,
                policyDecision.requiresFreshReview ||
                    policyDecision.requiresUserInput,
            ),
            trustedAuthorization,
            signal,
            reviewContext,
            settings: this.binding.settings,
            executionContext,
            packageApproval,
            isConversationScoped,
            onReviewStart: () => {
                this.activeReviews.add(action.digest);
                if (context.hasUI)
                    context.ui.setStatus(
                        "auto-review",
                        `Auto-review running (${this.activeReviews.size})`,
                    );
            },
            onReviewResult: (result) => {
                this.activeReviews.delete(action.digest);
                if (turnIdentity !== this.reviewContext.turnIdentity) return;
                if (result) this.reviewContext.assessment(action, result);
                if (!context.hasUI) return;
                const labels = {
                    approved: "approved",
                    denied: "denied",
                    "timed-out": "timed out",
                    aborted: "cancelled",
                    failed: "failed",
                };
                context.ui.setStatus(
                    "auto-review",
                    this.activeReviews.size
                        ? `Auto-review running (${this.activeReviews.size})`
                        : result
                          ? `Auto-review: ${labels[result.status]}`
                          : undefined,
                );
                if (
                    result &&
                    result.status !== "approved" &&
                    result.status !== "aborted"
                )
                    context.ui.notify(
                        `Auto-review ${labels[result.status]}: ${redact("assessment" in result ? result.assessment.rationale : result.reason).slice(0, 1000)}`,
                        "warning",
                    );
            },
            onInterrupt: () => {
                if (context.hasUI)
                    context.ui.notify(
                        "Auto-review stopped this turn after repeated denials.",
                        "warning",
                    );
                context.abort?.();
            },
        });
    }
    denied(
        admission: Admission,
        retryArguments?: Readonly<Record<string, Json>>,
    ): GuardError {
        if (admission.denialId && retryArguments)
            this.retryArguments.set(admission.denialId, retryArguments);
        const retained = new Set(
            this.approvals.lifecycle.recentDenials.map((item) => item.id),
        );
        for (const id of this.retryArguments.keys())
            if (!retained.has(id)) this.retryArguments.delete(id);
        if (admission.review) {
            const feedback = reviewFeedback(admission.review);
            return new GuardError(
                feedback.code,
                `[${feedback.code}] ${feedback.message}`,
            );
        }
        return new GuardError("PERMISSION_DENIED", admission.reason);
    }
    private ui(
        context: ExtensionContext,
        isOnceOnly = false,
    ): ApprovalUI | undefined {
        if (
            !context.hasUI ||
            (context.mode !== "tui" && context.mode !== "rpc")
        )
            return undefined;
        const scopes = {
            "Allow once": "once",
            "Allow for this session": "session",
            "Save as an allow rule": "persistent",
            Deny: "deny",
        } as const;
        return {
            select: async (action, delta, options) => {
                const text = `Tool: ${action.tool}\nWorking directory: ${action.cwd}\nInput: ${canonicalJson(action.args)}\nRequested scope: ${canonicalJson(delta)}`;
                const selected = await context.ui.select(
                    `Approve this action?\n${text}`,
                    isOnceOnly ? ["Allow once", "Deny"] : Object.keys(scopes),
                    {
                        signal: options.signal,
                        timeout: options.timeoutMs,
                        blockedKind: "permission",
                    },
                );
                if (selected && selected in scopes)
                    this.reviewContext.confirm({
                        actionDigest: action.digest,
                        action: JSON.parse(canonicalJson(action)),
                        requestedScope: JSON.parse(canonicalJson(delta)),
                        choice: selected,
                        scope: scopes[selected as keyof typeof scopes],
                    });
                return selected
                    ? scopes[selected as keyof typeof scopes]
                    : undefined;
            },
        };
    }
}
