import { readFile } from "node:fs/promises";
import {
    formatIssue,
    type NormalizedRedactionConfig,
    normalizeRedactionConfig,
    type RedactionConfig,
} from "@buyong/redact";
import { immutable } from "../canonical-json.js";
import { type ApprovalPolicy, GuardError } from "../contracts.js";
import { isDomainPattern } from "./domains.js";

export interface CommandRule {
    readonly prefix: readonly string[];
    readonly decision: "allow" | "ask" | "deny";
}
export interface GuardSettings {
    readonly isEnabled: boolean;
    readonly mode: "read-only" | "workspace-write";
    readonly commandRules: readonly CommandRule[];
    readonly allowedDomains: readonly string[];
    readonly reviewTimeoutMs: number;
    readonly approvalTimeoutMs: number;
    readonly executionTimeoutSeconds: number;
    readonly trustedTools: readonly string[];
    readonly approvalPolicy: ApprovalPolicy;
    readonly approvalsReviewer: "auto_review" | "user";
    readonly reviewModel: {
        readonly provider: string;
        readonly id: string;
    } | null;
    /** Replaces only the tenant policy; intrinsic risk, trust and outcome rules remain enforced. */
    readonly reviewPolicy: string | null;
    readonly reviewMaxRounds: number;
    readonly reviewMaxOutputTokens: number;
    readonly reviewContextChars: number;
    readonly reviewCacheTtlHours: number;
    readonly ruleFiles: readonly string[];
    readonly writableRoots: readonly string[];
    readonly excludeSlashTmp: boolean;
    readonly excludeTmpdir: boolean;
    readonly projectDocMaxBytes: number;
    readonly projectDocFallbackFilenames: readonly string[];
    readonly projectRootMarkers: readonly string[] | null;
    /** Additions to reviewer-bound masking; reviewer redaction itself cannot be disabled. */
    readonly redaction: NormalizedRedactionConfig;
}
/** Settings as callers supply them; validation fills omitted keys, including omitted redaction lists. */
export type GuardSettingsInput = Partial<Omit<GuardSettings, "redaction">> & {
    readonly redaction?: RedactionConfig;
};
export const DEFAULT_SETTINGS: GuardSettings = immutable({
    isEnabled: true,
    mode: "workspace-write",
    commandRules: [],
    allowedDomains: [],
    reviewTimeoutMs: 20_000,
    approvalTimeoutMs: 60_000,
    executionTimeoutSeconds: 120,
    trustedTools: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    reviewModel: null,
    reviewPolicy: null,
    reviewMaxRounds: 4,
    reviewMaxOutputTokens: 2048,
    reviewContextChars: 60000,
    reviewCacheTtlHours: 3,
    ruleFiles: [],
    writableRoots: [],
    excludeSlashTmp: false,
    excludeTmpdir: false,
    projectDocMaxBytes: 32768,
    projectDocFallbackFilenames: [],
    projectRootMarkers: null,
    redaction: {
        sensitiveFields: [],
        rules: [],
        exceptions: [],
        piiEntities: [],
    },
});
export function validateSettings(value: unknown): GuardSettings {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new GuardError("INVALID_SETTINGS", "Settings must be an object");
    const raw = value as Record<string, unknown>;
    for (const key of Object.keys(raw))
        if (!Object.hasOwn(DEFAULT_SETTINGS, key))
            throw new GuardError("INVALID_SETTINGS", `Unknown setting: ${key}`);
    const settings = { ...DEFAULT_SETTINGS, ...raw } as GuardSettings;
    if (typeof settings.isEnabled !== "boolean")
        throw new GuardError("INVALID_SETTINGS", "Invalid isEnabled");
    if (!["read-only", "workspace-write"].includes(settings.mode))
        throw new GuardError("INVALID_SETTINGS", "Unknown mode");
    for (const key of [
        "reviewTimeoutMs",
        "approvalTimeoutMs",
        "executionTimeoutSeconds",
    ] as const)
        if (!Number.isFinite(settings[key]) || settings[key] <= 0)
            throw new GuardError("INVALID_SETTINGS", `Invalid ${key}`);
    if (
        !Array.isArray(settings.allowedDomains) ||
        settings.allowedDomains.some((x) => !isDomainPattern(x))
    )
        throw new GuardError("INVALID_SETTINGS", "Invalid domains");
    if (
        !Array.isArray(settings.trustedTools) ||
        settings.trustedTools.some((x) => typeof x !== "string" || !x)
    )
        throw new GuardError("INVALID_SETTINGS", "Invalid trusted tools");
    const approval = settings.approvalPolicy;
    if (
        approval !== "on-request" &&
        approval !== "never" &&
        (!approval ||
            typeof approval !== "object" ||
            Array.isArray(approval) ||
            Object.keys(approval).some(
                (key) =>
                    !["sandbox", "rules", "mcp_elicitations"].includes(key),
            ) ||
            typeof approval.sandbox !== "boolean" ||
            typeof approval.rules !== "boolean" ||
            (approval.mcp_elicitations !== undefined &&
                typeof approval.mcp_elicitations !== "boolean"))
    )
        throw new GuardError("INVALID_SETTINGS", "Invalid approval policy");
    if (!["auto_review", "user"].includes(settings.approvalsReviewer))
        throw new GuardError("INVALID_SETTINGS", "Invalid approvals reviewer");
    if (
        settings.reviewModel !== null &&
        (!settings.reviewModel ||
            typeof settings.reviewModel !== "object" ||
            Array.isArray(settings.reviewModel) ||
            Object.keys(settings.reviewModel).some(
                (key) => !["provider", "id"].includes(key),
            ) ||
            ![settings.reviewModel.provider, settings.reviewModel.id].every(
                (value) =>
                    typeof value === "string" &&
                    value.trim().length > 0 &&
                    !/[\0\r\n]/.test(value),
            ))
    )
        throw new GuardError("INVALID_SETTINGS", "Invalid review model");
    if (
        settings.reviewPolicy !== null &&
        (typeof settings.reviewPolicy !== "string" ||
            !settings.reviewPolicy.trim() ||
            settings.reviewPolicy.length > 100000)
    )
        throw new GuardError("INVALID_SETTINGS", "Invalid reviewer policy");
    for (const [key, maximum] of [
        ["reviewMaxRounds", 16],
        ["reviewMaxOutputTokens", 16384],
        ["reviewContextChars", 500000],
        ["reviewCacheTtlHours", 12],
    ] as const)
        if (
            !Number.isInteger(settings[key]) ||
            settings[key] < 1 ||
            settings[key] > maximum
        )
            throw new GuardError("INVALID_SETTINGS", `Invalid ${key}`);
    for (const key of ["ruleFiles", "writableRoots"] as const)
        if (
            !Array.isArray(settings[key]) ||
            settings[key].some(
                (value) =>
                    typeof value !== "string" || !value || value.includes("\0"),
            )
        )
            throw new GuardError("INVALID_SETTINGS", `Invalid ${key}`);
    for (const key of ["excludeSlashTmp", "excludeTmpdir"] as const)
        if (typeof settings[key] !== "boolean")
            throw new GuardError("INVALID_SETTINGS", `Invalid ${key}`);
    if (
        !Number.isSafeInteger(settings.projectDocMaxBytes) ||
        settings.projectDocMaxBytes < 0 ||
        settings.projectDocMaxBytes > 1000000
    )
        throw new GuardError(
            "INVALID_SETTINGS",
            "Invalid project document byte budget",
        );
    for (const values of [
        settings.projectDocFallbackFilenames,
        settings.projectRootMarkers ?? [],
    ])
        if (
            !Array.isArray(values) ||
            values.some((value) => typeof value !== "string")
        )
            throw new GuardError(
                "INVALID_SETTINGS",
                "Invalid context discovery filenames",
            );
    if (!Array.isArray(settings.commandRules))
        throw new GuardError("INVALID_SETTINGS", "Invalid command rules");
    for (const rule of settings.commandRules) {
        if (
            !rule ||
            !["allow", "ask", "deny"].includes(rule.decision) ||
            !Array.isArray(rule.prefix) ||
            !rule.prefix.length ||
            rule.prefix.some(
                (x: unknown) => typeof x !== "string" || !x || /[\0\n]/.test(x),
            )
        )
            throw new GuardError("INVALID_SETTINGS", "Invalid command rule");
        if (Object.keys(rule).some((k) => !["prefix", "decision"].includes(k)))
            throw new GuardError(
                "INVALID_SETTINGS",
                "Unknown command rule field",
            );
    }
    const redaction =
        settings.redaction &&
        typeof settings.redaction === "object" &&
        !Array.isArray(settings.redaction)
            ? normalizeRedactionConfig(settings.redaction)
            : undefined;
    // Issues name only the key and index, never a pattern, value or parser message.
    if (!redaction || redaction.issues.length)
        throw new GuardError(
            "INVALID_SETTINGS",
            redaction
                ? `Invalid redaction: ${redaction.issues.map(formatIssue).join("; ")}`
                : "Invalid redaction",
        );
    return immutable(
        JSON.parse(
            JSON.stringify({ ...settings, redaction: redaction.config }),
        ),
    );
}
export async function loadSettings(path: string): Promise<GuardSettings> {
    try {
        return validateSettings(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
        throw new GuardError(
            "INVALID_SETTINGS",
            "Permission settings could not be loaded",
            { cause: error },
        );
    }
}
