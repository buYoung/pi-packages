import type { RuntimeDiscovery } from "../runtime/discovery.js";
import type { PlatformInfo } from "../runtime/platform.js";

/**
 * `ok`/`missing`: verified on this machine. `unverified`: implemented from documentation, not
 * exercised on this platform. `user-owned`: only the user can satisfy it. `skipped`: not applicable.
 */
export type CheckStatus =
    | "ok"
    | "missing"
    | "unverified"
    | "user-owned"
    | "skipped";

export interface PrerequisiteCheck {
    id: string;
    label: string;
    status: CheckStatus;
    detail: string;
    /** What the user should do; the package never performs these steps itself. */
    action?: string;
}

export interface SetupScriptResult {
    command: string;
    args: string[];
    exitCode: number | null;
    signal: string | null;
    outputTail: string;
    durationMs: number;
}

export interface PrerequisiteReport {
    platform: PlatformInfo;
    runtime: RuntimeDiscovery;
    checks: PrerequisiteCheck[];
    setupScript?: SetupScriptResult;
    piVersion: string;
}

const STATUS_TAGS: Record<CheckStatus, string> = {
    ok: "ok        ",
    missing: "MISSING   ",
    unverified: "unverified",
    "user-owned": "user-owned",
    skipped: "skipped   ",
};

export function formatPrerequisiteReport(report: PrerequisiteReport): string[] {
    const lines: string[] = [];
    for (const check of report.checks) {
        lines.push(
            `[${STATUS_TAGS[check.status]}] ${check.label}: ${check.detail}`,
        );
        if (check.action) lines.push(`             → ${check.action}`);
    }
    return lines;
}

/** First-time setup steps shown after the prerequisite report. */
export function formatSetupGuide(report: PrerequisiteReport): string[] {
    if (!report.platform.supported)
        return [
            `${report.platform.label} is not supported. Computer Use requires Codex Desktop on macOS or Windows.`,
        ];
    return [
        "First-time setup",
        "1. Install Codex Desktop (the Codex CLI alone is not enough) and sign in with a ChatGPT plan that includes Codex.",
        report.platform.platform === "darwin"
            ? "2. Computer Use: turn it on once in Codex Desktop, then allow Accessibility and Screen Recording for Codex Computer Use.app."
            : "2. Computer Use: turn it on once in Codex Desktop and allow any Windows prompt.",
        "3. Browser Use: install Chrome and the ChatGPT extension, then turn on the Chrome plugin in Codex Desktop.",
        "4. Run /computer-use-check again, then choose features in /computer-use.",
    ];
}
