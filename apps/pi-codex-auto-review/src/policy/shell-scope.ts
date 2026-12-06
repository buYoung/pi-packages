import { join } from "node:path";
import type { GuardAction, PermissionProfile } from "../contracts.js";
import type { ShellAnalysis } from "../shell/bash.js";
import {
    bashCommandEffects,
    type ShellTarget,
} from "../shell/command-effects.js";
import {
    bashFlavor,
    hasInnerGitComponent,
    protectedPathKey,
    windowsBashOperandPath,
} from "../shell/platform-paths.js";
import type { PowerShellCommand } from "../shell/powershell.js";
import { powershellCommandEffects } from "../shell/powershell-commands.js";
import { matchesDomain, normalizeHost } from "./domains.js";
import {
    canonicalPath,
    isProtectedWithin,
    isRemoteWindowsPath,
    isWithin,
} from "./paths.js";

/** Paths and domains a shell call needs beyond the permission profile. */
export interface RequestedScope {
    readPaths: string[];
    writePaths: string[];
    domains: string[];
}
/** An invalid request or a protected target denies the call outright. */
export interface ScopeDenial {
    readonly deniedReason: string;
}

/** Validates the escalation fields a shell call carries; `explicit` is absent unless requested. */
export function requestedPermissions(
    args: GuardAction["args"],
): ScopeDenial | { readonly explicit?: RequestedScope } {
    if (
        args.sandbox_permissions !== undefined &&
        !["use_default", "require_escalated"].includes(
            String(args.sandbox_permissions),
        )
    )
        return { deniedReason: "Invalid sandbox permission request" };
    const explicit = args.additional_permissions;
    if (explicit === undefined) return {};
    if (
        !explicit ||
        typeof explicit !== "object" ||
        Array.isArray(explicit) ||
        Object.keys(explicit).some(
            (key) => !["readPaths", "writePaths", "domains"].includes(key),
        )
    )
        return { deniedReason: "Invalid additional permissions" };
    const requested: RequestedScope = {
        readPaths: [],
        writePaths: [],
        domains: [],
    };
    for (const key of ["readPaths", "writePaths", "domains"] as const) {
        const values = explicit[key] ?? [];
        if (
            !Array.isArray(values) ||
            values.some(
                (value) =>
                    typeof value !== "string" || !value || value.includes("\0"),
            )
        )
            return { deniedReason: "Invalid permission list" };
        requested[key].push(...(values as string[]));
    }
    return { explicit: requested };
}

/**
 * Locates every analyzed command's reads, writes and network destinations, in command
 * order, and stops at the first one that hits an absolute deny.
 */
export async function commandScope(input: {
    readonly analysis: ShellAnalysis;
    readonly isPowerShell: boolean;
    readonly shellPath: string;
    readonly cwd: string;
    readonly profile: PermissionProfile;
}): Promise<
    | ScopeDenial
    | {
          readonly delta: RequestedScope;
          /** Reviewed targets without a canonical location; they cannot enter `delta`. */
          readonly unbound: ReadonlySet<"read" | "write">;
          readonly needsReview: boolean;
      }
> {
    const { analysis, isPowerShell, cwd, profile } = input;
    let needsReview = false;
    const delta: RequestedScope = {
        readPaths: [],
        writePaths: [],
        domains: [],
    };
    const flavor = isPowerShell
        ? undefined
        : bashFlavor(input.shellPath, process.platform);
    // Resolve an operand where this shell will; undefined means the location is unknown.
    // Remote UNC paths resolve lexically and stay protection-only.
    const locate = async (
        target: ShellTarget,
    ): Promise<{ path: string; isExact: boolean } | undefined> => {
        if (target.isUnlocatable) return undefined;
        const mapped =
            flavor === undefined || flavor === "posix"
                ? { path: target.operand, isExact: true }
                : windowsBashOperandPath(target.operand, cwd, flavor);
        if (!mapped) return undefined;
        const path = await canonicalPath(mapped.path, cwd);
        return {
            path,
            isExact:
                target.isExact && mapped.isExact && !isRemoteWindowsPath(path),
        };
    };
    const unbound = new Set<"read" | "write">();
    const gitDirectory = protectedPathKey(join(cwd, ".git"));
    const gitMetadata = (profile.readOnlyPaths ?? []).filter(
        (path) =>
            protectedPathKey(path) === gitDirectory ||
            hasInnerGitComponent(path),
    );
    for (const item of analysis.commands) {
        const effects = isPowerShell
            ? powershellCommandEffects(
                  item as PowerShellCommand,
                  analysis.isSupported,
              )
            : bashCommandEffects(item, analysis.isSupported);
        if (!effects.isKnown) needsReview = true;
        const writes: { path: string; isExact: boolean }[] = [];
        for (const target of effects.writes) {
            const located = await locate(target);
            if (located) writes.push(located);
            else {
                needsReview = true;
                unbound.add("write");
            }
        }
        if (effects.writesGitMetadata)
            writes.push(
                ...gitMetadata.map((path) => ({ path, isExact: true })),
            );
        for (const { path: target, isExact } of writes) {
            if (
                [...profile.denyRead, ...profile.denyWrite].some((root) =>
                    isProtectedWithin(target, root),
                )
            )
                return { deniedReason: "Command writes a protected path" };
            if (!isExact) {
                needsReview = true;
                unbound.add("write");
            } else if (
                !profile.writeRoots.some((root) => isWithin(target, root)) ||
                (profile.readOnlyPaths ?? []).some((root) =>
                    isProtectedWithin(target, root),
                )
            ) {
                needsReview = true;
                delta.writePaths.push(target);
            }
        }
        for (const read of effects.reads) {
            const located = await locate(read);
            if (!located) {
                needsReview = true;
                unbound.add("read");
                continue;
            }
            const { path: target, isExact } = located;
            if (
                profile.denyRead.some((root) => isProtectedWithin(target, root))
            )
                return { deniedReason: "Command reads a protected path" };
            if (!isExact) {
                needsReview = true;
                unbound.add("read");
            } else if (
                !profile.readRoots.some((root) => isWithin(target, root))
            ) {
                needsReview = true;
                delta.readPaths.push(target);
            }
        }
        if (effects.network) {
            const { urls, isIndirect } = effects.network;
            if (!urls.length || isIndirect) needsReview = true;
            for (const text of urls) {
                const domain = normalizeHost(new URL(text).hostname);
                if (
                    profile.deniedDomains.some((pattern) =>
                        matchesDomain(domain, pattern),
                    )
                )
                    return { deniedReason: "Network domain denied" };
                if (
                    !profile.allowedDomains.some((pattern) =>
                        matchesDomain(domain, pattern),
                    )
                ) {
                    delta.domains.push(domain);
                    needsReview = true;
                }
            }
        }
    }
    return { delta, unbound, needsReview };
}
