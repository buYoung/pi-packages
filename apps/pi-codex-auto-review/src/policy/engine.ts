import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalJson, digest, immutable } from "../canonical-json.js";
import {
    type DecisionKind,
    EMPTY_DELTA,
    type GuardAction,
    GuardError,
    type PermissionDelta,
    type PermissionProfile,
    type PolicyDecision,
    TOOL_NAMES,
} from "../contracts.js";
import { analyzeShell } from "../shell/bash.js";
import { analyzePowerShell } from "../shell/powershell.js";
import { CommandRules } from "./command-rules.js";
import { isNetworkHost, matchesDomain, normalizeHost } from "./domains.js";
import {
    canonicalPath,
    isProtectedWithin,
    isRemoteWindowsPath,
    isWithin,
    resolveToolPath,
} from "./paths.js";
import { createProfile } from "./profile.js";
import {
    type CompiledRules,
    defaultShellIdentity,
    evaluateRules,
} from "./rules.js";
import type { GuardSettings } from "./settings.js";
import { commandScope, requestedPermissions } from "./shell-scope.js";

export function decision(
    action: GuardAction,
    kind: DecisionKind,
    reason: string,
    delta: PermissionDelta = EMPTY_DELTA,
    isHardDeny = false,
): PolicyDecision {
    if (
        !["allow", "ask", "deny"].includes(kind) ||
        (isHardDeny && kind !== "deny")
    )
        throw new GuardError("INVALID_DECISION", "Invalid decision");
    return immutable({
        kind,
        reason,
        actionDigest: action.digest,
        delta: JSON.parse(canonicalJson(delta)),
        isHardDeny,
    });
}

export class PolicyEngine {
    private commandRules: CommandRules;
    private isInitialized: boolean;
    private compiledRules?: CompiledRules;
    private effectiveProfile: PermissionProfile;
    get profile(): PermissionProfile {
        return this.effectiveProfile;
    }
    get revision(): string {
        return digest({
            settings: this.settings,
            profile: this.profile,
            rules: this.commandRules.rules,
            ruleSources: this.commandRules.sources,
            compiledRules: this.compiledRules ?? null,
            reviewPolicyDigest: this.reviewPolicyDigest,
        });
    }
    /**
     * `reviewPolicyDigest` identifies the reviewer instructions that settings select; the
     * revision binds it so a reviewer policy change invalidates earlier actions and grants.
     */
    constructor(
        readonly settings: GuardSettings,
        profile: PermissionProfile,
        private readonly reviewPolicyDigest: string | null = null,
    ) {
        this.effectiveProfile = profile;
        this.commandRules = new CommandRules(
            settings.commandRules.map((rule) => ({
                pattern: rule.prefix,
                decision:
                    rule.decision === "ask"
                        ? "prompt"
                        : rule.decision === "deny"
                          ? "forbidden"
                          : "allow",
            })),
        );
        this.isInitialized = settings.ruleFiles.length === 0;
    }
    async initialize(cwd = process.cwd()): Promise<void> {
        if (this.isInitialized) return;
        const ruleSources = immutable(
            await Promise.all(
                this.settings.ruleFiles.map(async (path) => ({
                    name: resolve(cwd, path),
                    source: await readFile(resolve(cwd, path), "utf8"),
                })),
            ),
        );
        this.commandRules = new CommandRules(
            this.commandRules.rules,
            ruleSources,
        );
        this.compiledRules = await evaluateRules(ruleSources);
        const allowed = this.compiledRules.allowedDomains,
            denied = this.compiledRules.deniedDomains;
        this.effectiveProfile = createProfile({
            ...this.profile,
            allowedDomains: [
                ...new Set([
                    ...this.profile.allowedDomains.filter(
                        (host) => !denied.includes(host),
                    ),
                    ...allowed,
                ]),
            ],
            deniedDomains: [
                ...new Set([...this.profile.deniedDomains, ...denied]),
            ],
        });
        this.isInitialized = true;
    }
    async evaluate(
        action: GuardAction,
        signal?: AbortSignal,
    ): Promise<PolicyDecision> {
        if (!this.isInitialized)
            return decision(
                action,
                "deny",
                "Command rules have not been loaded",
                EMPTY_DELTA,
                true,
            );
        if (
            action.policyRevision !== this.revision ||
            action.permissionDigest !== digest(this.profile)
        )
            return decision(
                action,
                "deny",
                "Stale policy or permission profile",
                EMPTY_DELTA,
                true,
            );
        if (!TOOL_NAMES.includes(action.tool as never))
            return decision(
                action,
                "ask",
                "Unknown tool: annotations do not establish permission",
            );
        if (action.tool === "bash" || action.tool === "powershell")
            return this.shellDecision(action, signal);
        const input = action.args.path ?? action.cwd;
        if (typeof input !== "string")
            return decision(
                action,
                "deny",
                "Invalid path input",
                EMPTY_DELTA,
                true,
            );
        const target = await canonicalPath(
            await resolveToolPath(input, action.cwd, action.tool === "read"),
            action.cwd,
        );
        const profile = await this.resolvedProfile(action.cwd);
        const isWrite = action.tool === "write" || action.tool === "edit";
        if (
            profile.denyRead.some((p) => isProtectedWithin(target, p)) ||
            (isWrite &&
                profile.denyWrite.some((p) => isProtectedWithin(target, p)))
        )
            return decision(
                action,
                "deny",
                "Protected path",
                EMPTY_DELTA,
                true,
            );
        // A remote share is reviewed without resolving it before approval.
        if (isRemoteWindowsPath(target))
            return immutable({
                ...decision(
                    action,
                    "ask",
                    "Action outside the ordinary approval scope",
                ),
                unboundTargets: [isWrite ? "write" : "read"],
            });
        const canRead = profile.readRoots.some((p) => isWithin(target, p));
        const canWrite =
            !isWrite ||
            (profile.writeRoots.some((p) => isWithin(target, p)) &&
                !(profile.readOnlyPaths ?? []).some((p) =>
                    isProtectedWithin(target, p),
                ));
        if (canRead && canWrite)
            return decision(
                action,
                "allow",
                "Within current filesystem permissions",
            );
        return decision(
            action,
            "ask",
            "Action outside the ordinary approval scope",
            {
                readPaths: canRead ? [] : [target],
                writePaths: canWrite ? [] : [target],
                domains: [],
            },
        );
    }
    private async shellDecision(
        action: GuardAction,
        signal?: AbortSignal,
    ): Promise<PolicyDecision> {
        const profile = await this.resolvedProfile(action.cwd);
        const command = action.args.command;
        if (typeof command !== "string")
            return decision(
                action,
                "deny",
                "Invalid command input",
                EMPTY_DELTA,
                true,
            );
        const isPowerShell = action.tool === "powershell";
        const analysis = isPowerShell
            ? analyzePowerShell(command)
            : analyzeShell(command);
        // Controllers bind the effective shell; direct callers get the platform default identity.
        const shellPath =
            typeof action.args.shellPath === "string"
                ? action.args.shellPath
                : defaultShellIdentity(action.tool);
        const rules = await this.commandRules.evaluate(
            action.tool,
            command,
            shellPath,
            signal,
        );
        if (rules.forbidden)
            return decision(
                action,
                "deny",
                rules.forbidden.justification ??
                    "Command forbidden by trusted rule",
                EMPTY_DELTA,
                true,
            );
        const request = requestedPermissions(action.args);
        if ("deniedReason" in request)
            return decision(
                action,
                "deny",
                request.deniedReason,
                EMPTY_DELTA,
                true,
            );
        const scope = await commandScope({
            analysis,
            isPowerShell,
            shellPath,
            cwd: action.cwd,
            profile,
        });
        if ("deniedReason" in scope)
            return decision(
                action,
                "deny",
                scope.deniedReason,
                EMPTY_DELTA,
                true,
            );
        // Explicitly requested scope precedes the scope the command itself reaches.
        const delta = {
            readPaths: [
                ...(request.explicit?.readPaths ?? []),
                ...scope.delta.readPaths,
            ],
            writePaths: [
                ...(request.explicit?.writePaths ?? []),
                ...scope.delta.writePaths,
            ],
            domains: [
                ...(request.explicit?.domains ?? []),
                ...scope.delta.domains,
            ],
        };
        for (const key of ["readPaths", "writePaths"] as const)
            delta[key] = [
                ...new Set(
                    await Promise.all(
                        delta[key].map((path) =>
                            canonicalPath(path, action.cwd),
                        ),
                    ),
                ),
            ];
        if (
            delta.readPaths.some((path) =>
                profile.denyRead.some((root) => isProtectedWithin(path, root)),
            ) ||
            delta.writePaths.some((path) =>
                [...profile.denyRead, ...profile.denyWrite].some((root) =>
                    isProtectedWithin(path, root),
                ),
            ) ||
            delta.domains.some(
                (host) =>
                    !isNetworkHost(host) ||
                    profile.deniedDomains.some((pattern) =>
                        matchesDomain(host, pattern),
                    ),
            )
        )
            return decision(
                action,
                "deny",
                "Requested permissions target an absolute deny",
                EMPTY_DELTA,
                true,
            );
        const boundDelta = {
            ...delta,
            domains: [...new Set(delta.domains.map(normalizeHost))],
        };
        const unboundTargets = scope.unbound.size
            ? { unboundTargets: [...scope.unbound].sort() }
            : {};
        // Absolute denies precede rule allows; a target without a canonical location
        // cannot be checked against them, so it is reviewed instead of rule-authorized.
        if (rules.isAllowed && !scope.unbound.size)
            return immutable({
                ...decision(
                    action,
                    "allow",
                    "Trusted prefix rule authorizes this command",
                    boundDelta,
                ),
                authority: {
                    kind: "command-rule",
                    actionDigest: action.digest,
                    ruleDigest: digest(rules.matches),
                },
            });
        const isFullRequest =
            action.args.sandbox_permissions === "require_escalated" &&
            request.explicit === undefined;
        const shouldAsk =
            !analysis.isSupported ||
            Boolean(rules.prompted) ||
            request.explicit !== undefined ||
            scope.needsReview ||
            action.args.sandbox_permissions === "require_escalated";
        const reason =
            rules.prompted?.justification ??
            (shouldAsk
                ? "Command requires approval review"
                : "Within the ordinary approval scope");
        return immutable({
            ...decision(
                action,
                shouldAsk ? "ask" : "allow",
                reason,
                boundDelta,
            ),
            approvalCategory: rules.prompted ? "rules" : "sandbox",
            ...unboundTargets,
            ...(isFullRequest
                ? {
                      authority: {
                          kind: "reviewed-command",
                          actionDigest: action.digest,
                      },
                  }
                : {}),
        });
    }
    private async resolvedProfile(cwd: string): Promise<PermissionProfile> {
        const result = { ...this.profile };
        for (const key of [
            "readRoots",
            "writeRoots",
            "denyRead",
            "denyWrite",
        ] as const)
            result[key] = await Promise.all(
                this.profile[key].map((path) => canonicalPath(path, cwd)),
            );
        if (this.profile.readOnlyPaths)
            result.readOnlyPaths = await Promise.all(
                this.profile.readOnlyPaths.map((path) =>
                    canonicalPath(path, cwd),
                ),
            );
        return result;
    }
}
