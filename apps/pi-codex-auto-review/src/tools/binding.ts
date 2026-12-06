import type { ActionSource } from "../contracts.js";
import type { PolicyEngine } from "../policy/engine.js";
import type { GuardSettings } from "../policy/settings.js";

/**
 * The controller's current session and settings binding. Collaborators read it at call
 * time: settings updates replace the policy and settings, and session resets replace the
 * session ID and signal.
 */
export interface GuardBinding {
    readonly policy: PolicyEngine;
    readonly settings: GuardSettings;
    /** Bash path from Pi's current settings; unset keeps Pi's own resolver. */
    readonly shellPath: string | undefined;
    readonly sessionId: string;
    /** Aborts when the session or settings change, or the controller closes. */
    readonly signal: AbortSignal;
    readonly isFullAccess: boolean;
    assertReady(): void;
    sourceOf(toolCallId: string): ActionSource;
    completeCall(toolCallId: string): void;
}
