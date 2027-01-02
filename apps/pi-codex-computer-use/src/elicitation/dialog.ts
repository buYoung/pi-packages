import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
    ElicitationHandler,
    ElicitationResult,
} from "../connection/connection.js";
import type { BridgeLog } from "../connection/log.js";
import type { ActiveCall, ActiveCallTracker } from "../tools/active-call.js";
import {
    AUTO_APPROVE_RESPONSE,
    type Classification,
    classify,
    DECLINE_REASONS,
    declineWithMessage,
    type FormField,
} from "./classification.js";
import {
    type PersistentApprovalStore,
    persistentApprovalApp,
} from "./persistent-approvals.js";

/*
 * Asks the user about runtime approval requests with Codex's TUI option set
 * (tui/src/bottom_pane/mcp_server_elicitation.rs) and answers with the responses Codex sends.
 */

export type ApprovalChoice =
    "accept" | "accept_session" | "accept_always" | "decline" | "cancel";

export interface DialogOption {
    label: string;
    description: string;
    value: ApprovalChoice;
}

/** Codex TUI option set: Allow, Allow for this session, Always allow, then Cancel (tool approvals) or Deny + Cancel. */
export function buildOptions(classification: Classification): DialogOption[] {
    const isTool = classification.kind === "tool-approval";
    const options: DialogOption[] = [
        {
            label: "Allow",
            description: isTool
                ? "Run the tool and continue"
                : "Allow this request and continue",
            value: "accept",
        },
    ];
    if (classification.persistModes.includes("session"))
        options.push({
            label: "Allow for this session",
            description: isTool
                ? "Run the tool and remember this choice for this session"
                : "Allow this request and remember this choice for this session",
            value: "accept_session",
        });
    if (classification.persistModes.includes("always"))
        options.push({
            label: "Always allow",
            description: isTool
                ? "Run the tool and remember this choice for future tool calls"
                : "Allow this request and remember this choice for future requests",
            value: "accept_always",
        });
    if (isTool)
        options.push({
            label: "Cancel",
            description: "Cancel this tool call",
            value: "cancel",
        });
    else
        options.push(
            {
                label: "Deny",
                description: "Decline this request and continue",
                value: "decline",
            },
            {
                label: "Cancel",
                description: "Cancel this request",
                value: "cancel",
            },
        );
    return options;
}

/** Codex TUI `submit_answers` mapping; a dismissed dialog is `cancel`. */
export function responseForChoice(
    choice: ApprovalChoice | undefined,
): ElicitationResult {
    switch (choice) {
        case "accept":
            return { action: "accept" };
        case "accept_session":
            return { action: "accept", _meta: { persist: "session" } };
        case "accept_always":
            return { action: "accept", _meta: { persist: "always" } };
        case "decline":
            return { action: "decline" };
        default:
            return { action: "cancel" };
    }
}

/** Dialog title: the request message, who asks, risk, and the display rows Codex shows. */
export function formatDialogTitle(classification: Classification): string {
    const lines = [classification.message || "Approval requested"];
    const who = [
        classification.connectorName ?? classification.connectorId,
        classification.toolTitle ??
            (classification.toolName && classification.toolName !== "js"
                ? classification.toolName
                : undefined),
    ]
        .filter(Boolean)
        .join(" · ");
    if (who) lines.push(who);
    if (classification.riskLevel && classification.riskLevel !== "low")
        lines.push(`Risk: ${classification.riskLevel}`);
    for (const param of classification.displayParams)
        lines.push(`${param.displayName}: ${param.value}`);
    return lines.join("\n");
}

function optionLabel(option: DialogOption): string {
    return `${option.label} — ${option.description}`;
}

function combineSignals(
    signals: (AbortSignal | undefined)[],
): AbortSignal | undefined {
    const present = signals.filter(
        (signal): signal is AbortSignal => signal !== undefined,
    );
    if (present.length === 0) return undefined;
    return present.length === 1 ? present[0] : AbortSignal.any(present);
}

async function askField(
    ctx: ExtensionContext,
    field: FormField,
    signal: AbortSignal | undefined,
): Promise<{ value: unknown } | undefined> {
    const title = field.required ? `${field.label} (required)` : field.label;
    const options = { signal };
    switch (field.input.kind) {
        case "boolean": {
            const choice = await ctx.ui.select(
                `${title}\n${field.prompt}`,
                ["True", "False"],
                options,
            );
            if (choice === undefined) return undefined;
            return { value: choice === "True" };
        }
        case "enum": {
            const labels = field.input.options.map((option) => option.label);
            const choice = await ctx.ui.select(
                `${title}\n${field.prompt}`,
                labels,
                options,
            );
            if (choice === undefined) return undefined;
            const index = labels.indexOf(choice);
            return index >= 0
                ? { value: field.input.options[index].value }
                : undefined;
        }
        case "text":
        case "number": {
            let error = "";
            for (;;) {
                const raw = await ctx.ui.input(
                    `${title}\n${field.prompt}${error ? `\n${error}` : ""}`,
                    undefined,
                    options,
                );
                if (raw === undefined) return undefined;
                if (field.input.kind === "text") {
                    if (
                        field.input.minLength !== undefined &&
                        raw.length < field.input.minLength
                    ) {
                        error = `Enter at least ${field.input.minLength} characters.`;
                        continue;
                    }
                    if (
                        field.input.maxLength !== undefined &&
                        raw.length > field.input.maxLength
                    ) {
                        error = `Enter at most ${field.input.maxLength} characters.`;
                        continue;
                    }
                    if (!raw && field.required) {
                        error = "A value is required.";
                        continue;
                    }
                    return { value: raw };
                }
                const parsed = Number(raw.trim());
                if (!raw.trim() || !Number.isFinite(parsed)) {
                    error = "Enter a finite number.";
                    continue;
                }
                if (field.input.integer && !Number.isInteger(parsed)) {
                    error = "Enter a whole number.";
                    continue;
                }
                if (
                    field.input.minimum !== undefined &&
                    parsed < field.input.minimum
                ) {
                    error = `Enter a number of at least ${field.input.minimum}.`;
                    continue;
                }
                if (
                    field.input.maximum !== undefined &&
                    parsed > field.input.maximum
                ) {
                    error = `Enter a number of at most ${field.input.maximum}.`;
                    continue;
                }
                return { value: parsed };
            }
        }
        default:
            return undefined;
    }
}

export interface ElicitationHost {
    /** The bridged call whose runtime code asked for confirmation. */
    activeCalls: ActiveCallTracker;
    /** Used when no bridged call is active (should not happen); the last session context. */
    getFallbackContext(): ExtensionContext | undefined;
    log: BridgeLog;
    /** Fallback store for macOS "Always allow" Computer Use app approvals when TCC blocks the runtime store. */
    persistentApprovals?: PersistentApprovalStore;
}

function noteForActiveCall(active: ActiveCall | undefined, note: string): void {
    if (active && !active.notes.includes(note)) active.notes.push(note);
}

/**
 * The `elicitation/create` handler installed on the bridge connection. Auto-approves what Codex's
 * user reviewer auto-approves, declines what pi cannot render, and otherwise asks the user with
 * Codex's option set; without UI it declines with `_meta.message`.
 */
export function createElicitationHandler(
    host: ElicitationHost,
): ElicitationHandler {
    return async (params, context) => {
        const classification = classify(params);
        const active = host.activeCalls.current;
        host.log.write("elicitation-request", {
            kind: classification.kind,
            message: classification.message,
            callId: active?.callId,
            meta: params._meta,
            requestedSchema: params.requestedSchema,
        });
        const signal = combineSignals([active?.signal, context.signal]);
        if (signal?.aborted) {
            host.log.write("elicitation-cancelled", {
                kind: classification.kind,
                reason: "aborted",
            });
            return classification.kind === "auto-approve"
                ? {
                      action: "cancel",
                      _meta: { approvals_reviewer: "auto_review" },
                  }
                : { action: "cancel" };
        }
        if (classification.kind === "auto-approve") {
            host.log.write("elicitation-auto-approved", { meta: params._meta });
            return { ...AUTO_APPROVE_RESPONSE, content: {} };
        }
        if (classification.declineReason) {
            noteForActiveCall(active, classification.declineReason);
            host.log.write("elicitation-declined", {
                kind: classification.kind,
                reason: classification.declineReason,
            });
            return declineWithMessage(classification.declineReason);
        }
        const rememberedApp = persistentApprovalApp(classification);
        const isRuntimeStoreBlocked =
            rememberedApp && host.persistentApprovals
                ? await host.persistentApprovals.isRuntimeStoreBlocked()
                : false;
        if (
            rememberedApp &&
            isRuntimeStoreBlocked &&
            host.persistentApprovals &&
            (await host.persistentApprovals.has(rememberedApp))
        ) {
            // Seed node_repl's writable session file when offered so later calls in this session avoid extra round-trips.
            const response = classification.persistModes.includes("session")
                ? responseForChoice("accept_session")
                : responseForChoice("accept");
            host.log.write("elicitation-auto-approved", {
                reason: "persistent-fallback",
                app: rememberedApp,
                response,
                meta: params._meta,
            });
            return response;
        }
        const ctx = active?.ctx ?? host.getFallbackContext();
        if (!ctx?.hasUI) {
            noteForActiveCall(active, DECLINE_REASONS.noUi);
            host.log.write("elicitation-declined", {
                kind: classification.kind,
                reason: "no-ui",
            });
            return declineWithMessage(DECLINE_REASONS.noUi);
        }
        const startedAt = Date.now();
        if (classification.kind === "form") {
            const content: Record<string, unknown> = {};
            for (const field of classification.fields) {
                const answer = await askField(ctx, field, signal);
                if (answer === undefined) {
                    host.log.write("elicitation-cancelled", {
                        kind: "form",
                        field: field.id,
                        waitedMs: Date.now() - startedAt,
                    });
                    return { action: "cancel" };
                }
                content[field.id] = answer.value;
            }
            host.log.write("elicitation-answered", {
                kind: "form",
                fields: Object.keys(content),
                waitedMs: Date.now() - startedAt,
            });
            return { action: "accept", content };
        }
        const options = buildOptions(classification);
        const labels = options.map(optionLabel);
        const chosen = await ctx.ui.select(
            formatDialogTitle(classification),
            labels,
            { signal, blockedKind: "permission" },
        );
        const choice = options[labels.indexOf(chosen ?? "")]?.value;
        const response = responseForChoice(choice);
        if (
            choice === "accept_always" &&
            rememberedApp &&
            isRuntimeStoreBlocked &&
            host.persistentApprovals
        ) {
            try {
                await host.persistentApprovals.allow(rememberedApp);
            } catch (error) {
                host.log.write("persistent-approval-save-failed", {
                    app: rememberedApp,
                    error:
                        error instanceof Error ? error.message : String(error),
                });
            }
        }
        host.log.write(
            response.action === "cancel"
                ? "elicitation-cancelled"
                : "elicitation-answered",
            {
                kind: classification.kind,
                choice: choice ?? "dismissed",
                response,
                waitedMs: Date.now() - startedAt,
            },
        );
        return response;
    };
}
