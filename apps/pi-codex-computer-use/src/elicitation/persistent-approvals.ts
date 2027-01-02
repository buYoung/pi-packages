import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
    access,
    mkdir,
    readFile,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Classification } from "./classification.js";

const APPROVALS_VERSION = 1;

/**
 * Newer Codex Desktop `node_repl` builds store macOS "Always allow" Computer Use app approvals in
 * OpenAI's App Group Container. When Pi runs under a terminal or IDE without Full Disk Access,
 * macOS TCC rejects opening this container with `EPERM`, so `node_repl` silently fails to persist
 * or read those grants and re-prompts on every tool call.
 */
export const MACOS_GROUP_CONTAINER_RELATIVE_PATH = [
    "Library",
    "Group Containers",
    "2DC432GLL2.com.openai.sky.CUAService",
] as const;

export const MACOS_APPROVALS_RELATIVE_PATH = [
    ...MACOS_GROUP_CONTAINER_RELATIVE_PATH,
    "Library",
    "Application Support",
    "Software",
    "ComputerUseAppApprovals.json",
] as const;

export interface RuntimeApprovalAccessOptions {
    platform?: NodeJS.Platform;
    homeDir?: string;
    checkAccess?: (path: string) => Promise<void>;
}

function isPermissionDenied(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM" || code === "EACCES";
}

function normalizeAppId(appId: string): string {
    return appId.trim().toLowerCase();
}

/**
 * Returns true on macOS when the current host process cannot access Codex's Computer Use App Group
 * Container due to TCC (`EPERM`/`EACCES`). On other platforms, or when the container is accessible,
 * `node_repl` persists `"always"` grants itself and Pi should not maintain a separate copy.
 */
export async function isMacOSRuntimeApprovalsBlocked(
    options: RuntimeApprovalAccessOptions = {},
): Promise<boolean> {
    if ((options.platform ?? process.platform) !== "darwin") return false;
    const home = options.homeDir ?? homedir();
    if (!home) return false;
    const checkAccess =
        options.checkAccess ??
        ((path: string) => access(path, constants.R_OK | constants.W_OK));
    const groupContainerPath = join(
        home,
        ...MACOS_GROUP_CONTAINER_RELATIVE_PATH,
    );
    try {
        await checkAccess(groupContainerPath);
    } catch (error) {
        return isPermissionDenied(error);
    }
    const approvalsPath = join(home, ...MACOS_APPROVALS_RELATIVE_PATH);
    try {
        await checkAccess(approvalsPath);
        return false;
    } catch (error) {
        return isPermissionDenied(error);
    }
}

/**
 * Extracts the normalized bundle identifier when a request is eligible for persistent Computer Use
 * app approval fallback. Respects runtime policy: if the runtime omits `"always"` from `persist`
 * (for example, under org policy or for audio recording), this returns `undefined`.
 */
export function persistentApprovalApp(
    classification: Classification,
): string | undefined {
    if (
        classification.kind !== "tool-approval" ||
        classification.connectorId !== "computer-use" ||
        !classification.persistModes.includes("always") ||
        classification.isSensitiveAction ||
        classification.requiresUserInput ||
        !classification.appId
    )
        return undefined;
    const normalized = normalizeAppId(classification.appId);
    return normalized || undefined;
}

function parseStoredApps(raw: string): string[] | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.version !== APPROVALS_VERSION || !Array.isArray(record.apps))
        return undefined;
    const apps: string[] = [];
    for (const entry of record.apps) {
        if (typeof entry !== "string") return undefined;
        const normalized = normalizeAppId(entry);
        if (normalized) apps.push(normalized);
    }
    return apps;
}

export interface PersistentApprovalStoreOptions {
    isRuntimeBlocked?: () => Promise<boolean>;
}

/**
 * Fallback store for macOS `"Always allow"` Computer Use app grants when macOS TCC blocks
 * `node_repl` from accessing its own App Group Container. Fails closed on missing or invalid data.
 */
export class PersistentApprovalStore {
    private readonly checkRuntimeBlocked: () => Promise<boolean>;
    private blockedPromise: Promise<boolean> | undefined;

    constructor(
        readonly path: string,
        options: PersistentApprovalStoreOptions = {},
    ) {
        this.checkRuntimeBlocked =
            options.isRuntimeBlocked ??
            (() => isMacOSRuntimeApprovalsBlocked());
    }

    isRuntimeStoreBlocked(): Promise<boolean> {
        if (!this.blockedPromise)
            this.blockedPromise = this.checkRuntimeBlocked().catch(() => false);
        return this.blockedPromise;
    }

    async has(appId: string): Promise<boolean> {
        const normalized = normalizeAppId(appId);
        if (!normalized) return false;
        let raw: string;
        try {
            raw = await readFile(this.path, "utf8");
        } catch {
            return false;
        }
        const apps = parseStoredApps(raw);
        return apps?.includes(normalized) ?? false;
    }

    /** Atomically records `appId` with owner-only permissions; refuses to overwrite corrupt files. */
    async allow(appId: string): Promise<void> {
        const normalized = normalizeAppId(appId);
        if (!normalized) return;
        const existing = new Set<string>();
        try {
            const raw = await readFile(this.path, "utf8");
            const parsed = parseStoredApps(raw);
            if (!parsed)
                throw new Error(`invalid persistent approvals in ${this.path}`);
            for (const entry of parsed) existing.add(entry);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (existing.has(normalized)) return;
        existing.add(normalized);
        const apps = [...existing].sort();
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${randomUUID()}.tmp`;
        try {
            await writeFile(
                temporary,
                `${JSON.stringify({ version: APPROVALS_VERSION, apps }, null, 2)}\n`,
                { flag: "wx", mode: 0o600 },
            );
            await rename(temporary, this.path);
        } finally {
            await rm(temporary, { force: true });
        }
    }
}
