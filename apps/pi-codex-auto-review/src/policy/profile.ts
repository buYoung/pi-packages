import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, immutable } from "../canonical-json.js";
import { GuardError, type PermissionProfile } from "../contracts.js";
import { isDomainPattern, normalizeHost } from "./domains.js";
import { canonicalPath } from "./paths.js";
import type { GuardSettings } from "./settings.js";

export function createProfile(input: PermissionProfile): PermissionProfile {
    if (!["read-only", "workspace-write"].includes(input.mode))
        throw new GuardError("INVALID_PROFILE", "Unknown permission mode");
    for (const key of [
        "readRoots",
        "writeRoots",
        "denyRead",
        "denyWrite",
    ] as const) {
        if (
            !Array.isArray(input[key]) ||
            input[key].some(
                (p) =>
                    typeof p !== "string" || !isAbsolute(p) || p.includes("\0"),
            )
        )
            throw new GuardError("INVALID_PROFILE", `Invalid ${key}`);
    }
    if (
        input.readOnlyPaths !== undefined &&
        (!Array.isArray(input.readOnlyPaths) ||
            input.readOnlyPaths.some(
                (path) =>
                    typeof path !== "string" ||
                    !isAbsolute(path) ||
                    path.includes("\0"),
            ))
    )
        throw new GuardError("INVALID_PROFILE", "Invalid readOnlyPaths");
    if (input.mode === "read-only" && input.writeRoots.length)
        throw new GuardError(
            "INVALID_PROFILE",
            "Read-only profiles cannot contain write roots",
        );
    for (const key of ["allowedDomains", "deniedDomains"] as const) {
        if (
            !Array.isArray(input[key]) ||
            input[key].some((p) => !isDomainPattern(p))
        )
            throw new GuardError("INVALID_PROFILE", `Invalid ${key}`);
    }
    return immutable(
        JSON.parse(
            canonicalJson({
                ...input,
                allowedDomains: input.allowedDomains.map(normalizeHost),
                deniedDomains: input.deniedDomains.map(normalizeHost),
            }),
        ) as PermissionProfile,
    );
}
/** Codex `/tmp` and `$TMPDIR` roots; Windows has no `/tmp`, so only its temporary directory applies. */
export function defaultTemporaryRoots(
    settings: Pick<GuardSettings, "excludeSlashTmp" | "excludeTmpdir">,
    platform: NodeJS.Platform = process.platform,
    temporaryDirectory = tmpdir(),
): string[] {
    return [
        ...(!settings.excludeSlashTmp && platform !== "win32" ? ["/tmp"] : []),
        ...(!settings.excludeTmpdir ? [temporaryDirectory] : []),
    ];
}
export async function defaultProfile(
    cwd: string,
    settings: GuardSettings,
    controlPaths: readonly string[] = [],
    trustedExtensionPaths: readonly string[] = [],
): Promise<PermissionProfile> {
    const workspace = await canonicalPath(cwd, cwd);
    // Codex workspace-write reads everything; only guard control and rule files stay hidden.
    const hardRead = [...controlPaths, ...settings.ruleFiles];
    const hardWrite = [
        ...hardRead,
        join(workspace, ".pi", "guard"),
        fileURLToPath(new URL("../", import.meta.url)),
    ];
    const roots = [
        ...new Set(
            await Promise.all(
                [
                    workspace,
                    ...settings.writableRoots,
                    ...defaultTemporaryRoots(settings),
                ].map((path) => canonicalPath(path, cwd)),
            ),
        ),
    ];
    const readOnlyPaths: string[] = [];
    for (const input of trustedExtensionPaths) {
        const path = await canonicalPath(input, cwd);
        // A trusted module can import sibling modules; protect its containing code directory.
        hardWrite.push((await stat(path)).isDirectory() ? path : dirname(path));
    }
    for (const root of roots) {
        const git = join(root, ".git");
        readOnlyPaths.push(await canonicalPath(git, cwd));
        try {
            if ((await stat(git)).isFile()) {
                const pointer = /^gitdir:\s*(.+)$/m
                    .exec(await readFile(git, "utf8"))?.[1]
                    ?.trim();
                // Windows checkouts may end the pointer line with CRLF.
                if (pointer)
                    readOnlyPaths.push(
                        await canonicalPath(resolve(root, pointer), cwd),
                    );
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        for (const name of [".agents", ".codex", ".aws"]) {
            const path = join(root, name);
            try {
                if ((await stat(path)).isDirectory())
                    readOnlyPaths.push(await canonicalPath(path, cwd));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
            }
        }
        // Like Codex project .codex metadata, project .pi edits go through approval review.
        readOnlyPaths.push(await canonicalPath(join(root, ".pi"), cwd));
        hardWrite.push(join(root, ".pi", "guard"));
    }
    return createProfile({
        mode: settings.mode,
        readRoots: ["/"],
        writeRoots: settings.mode === "workspace-write" ? roots : [],
        denyRead: await Promise.all(hardRead.map((p) => canonicalPath(p, cwd))),
        denyWrite: await Promise.all(
            hardWrite.map((p) => canonicalPath(p, cwd)),
        ),
        readOnlyPaths,
        allowedDomains: [...settings.allowedDomains],
        deniedDomains: [],
    });
}
