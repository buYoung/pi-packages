import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
    ExtensionContext,
    SessionEntry,
    SessionHeader,
} from "@earendil-works/pi-coding-agent";
import {
    observeRepository,
    type RepositoryObservation,
    repositoryScope,
} from "../repositories.js";
import { canonicalCwd, digest, workspaceScope } from "../safety.js";
import type { RolloutSource } from "../store/memory-record.js";
import {
    entryExposure,
    externalSummaryIds,
    type MemoryExposure,
    RECALL_ENTRY,
    type SessionEntryLookup,
    strongerExposure,
} from "./exposure.js";
import { conversationParts, partId } from "./parts.js";
import { extractionProjection, fitItems, renderItems } from "./rendering.js";
import { readSessionFile } from "./session-file.js";

export const ORIGIN_ENTRY = "pi-codex-memory.origin";
/** A session's repository binding and, when it was attached to a conversation already under way, where it starts. */
interface SessionBinding {
    repository: RepositoryObservation;
    /** The origin entry the binding applies from; undefined when it covers the whole session. */
    attachmentId?: string;
}
function sessionBinding(
    branch: readonly SessionEntry[],
): SessionBinding | undefined {
    for (const entry of branch) {
        if (entry.type !== "custom" || entry.customType !== ORIGIN_ENTRY)
            continue;
        const data = entry.data as
            | {
                  version?: number;
                  isInteractiveRoot?: boolean;
                  repository?: RepositoryObservation;
              }
            | undefined;
        if (data?.version !== 3 || data.isInteractiveRoot !== true) continue;
        const value = data.repository;
        if (
            (value?.binding === "session_start" ||
                value?.binding === "attached") &&
            typeof value.scope === "string" &&
            /^repository-[a-f0-9]{24}$/.test(value.scope) &&
            typeof value.commonDirectory === "string" &&
            typeof value.worktreeRoot === "string" &&
            Number.isSafeInteger(value.capturedAtMs) &&
            (value.branchAtCapture === null ||
                typeof value.branchAtCapture === "string") &&
            repositoryScope(value.commonDirectory) === value.scope
        )
            return {
                repository: {
                    scope: value.scope,
                    commonDirectory: value.commonDirectory,
                    worktreeRoot: value.worktreeRoot,
                    branchAtCapture: value.branchAtCapture,
                    capturedAtMs: value.capturedAtMs,
                    binding: value.binding,
                },
                ...(value.binding === "attached"
                    ? { attachmentId: entry.id }
                    : {}),
            };
    }
    return undefined;
}
export function sourceScope(
    source: Pick<RolloutSource, "cwd" | "repository">,
): string {
    return source.repository?.scope ?? workspaceScope(source.cwd);
}
/** Fingerprints exclude checkout state, so a source that moved to another scope is compared separately. */
export function isSameSource(
    latest: RolloutSource | null,
    source: RolloutSource,
): boolean {
    return (
        !!latest &&
        latest.fingerprint === source.fingerprint &&
        sourceScope(latest) === sourceScope(source)
    );
}
export interface SourceOptions {
    /** Only parts that belong to this scope; global keeps every part. */
    expectedScope?: string;
    /** In a repository scope, only parts the session's own repository binding covers. */
    requireBinding?: boolean;
    /** Closed parts that ended earlier are left out; the latest part goes with its file. */
    oldestPartMs?: number;
}
/** The session's parts as sources, latest first. */
function sessionSources(
    header: SessionHeader,
    file: string,
    maxBytes: number,
    branch: readonly SessionEntry[],
    getEntry: SessionEntryLookup,
    fallbackTimeMs: number,
    options: SourceOptions & {
        fileSizeBytes?: number;
        fileModifiedAtMs?: number;
    } = {},
): RolloutSource[] {
    // Missing ancestry cannot establish which original evidence is safe to recover.
    if (!branch.length || branch[0]!.parentId !== null) return [];
    const binding = sessionBinding(branch),
        observed = observeRepository(header.cwd);
    // The current checkout only verifies membership; later checkouts must not rewrite recorded provenance.
    if (binding && observed && binding.repository.scope !== observed.scope)
        return [];
    const { expectedScope, requireBinding, oldestPartMs } = options;
    const isInScope = (repository: RepositoryObservation | undefined) =>
        !expectedScope ||
        expectedScope === "global" ||
        sourceScope({
            cwd: header.cwd,
            ...(repository ? { repository } : {}),
        }) === expectedScope;
    const canUseBound = !!binding && isInScope(binding.repository);
    const canUseUnbound =
        (!binding || !!binding.attachmentId) &&
        !(requireBinding && expectedScope?.startsWith("repository-")) &&
        isInScope(observed);
    // Nothing is rendered for a session no part of which can belong to the expected scope.
    if (!canUseBound && !canUseUnbound) return [];
    const projection = extractionProjection(branch);
    const recalledEntries = new Map<string, MemoryExposure>();
    const externalSummaries = externalSummaryIds(branch, getEntry);
    let exposure: MemoryExposure | undefined;
    for (const entry of branch) {
        if (
            entry.type === "message" &&
            entry.message.role === "user" &&
            exposure !== "external"
        )
            exposure = undefined;
        exposure = strongerExposure(
            exposure,
            externalSummaries.has(entry.id) ? "external" : entryExposure(entry),
        );
        if (
            exposure &&
            ((entry.type === "message" && entry.message.role === "assistant") ||
                entry.type === "branch_summary" ||
                entry.type === "compaction")
        )
            recalledEntries.set(entry.id, exposure);
    }
    const parts = conversationParts(
        projection,
        renderItems(projection, recalledEntries),
        binding?.attachmentId,
    );
    const attachmentIndex = binding?.attachmentId
        ? projection.entries.findIndex(
              ({ sourceEntry }) => sourceEntry.id === binding.attachmentId,
          )
        : -1;
    const partIds = parts.map((part) => partId(header.id, branch[0]!, part));
    const sources: RolloutSource[] = [];
    parts.forEach((part, index) => {
        const isBound =
            !!binding &&
            (!binding.attachmentId ||
                attachmentIndex < 0 ||
                part.from >= attachmentIndex);
        if (isBound ? !canUseBound : !canUseUnbound) return;
        let last: SessionEntry | undefined;
        for (
            let entryIndex = part.to - 1;
            entryIndex >= part.from;
            entryIndex--
        ) {
            const entry = projection.entries[entryIndex]!.sourceEntry;
            if (
                entry.type === "message" ||
                entry.type === "context_edit" ||
                entry.type === "branch_summary"
            ) {
                last = entry;
                break;
            }
        }
        const leafId = last?.id ?? null;
        const timeMs = last ? Date.parse(last.timestamp) : fallbackTimeMs;
        const updatedAtMs = Number.isFinite(timeMs) ? timeMs : fallbackTimeMs;
        if (
            part.end &&
            oldestPartMs !== undefined &&
            updatedAtMs < oldestPartMs
        )
            return;
        const text = fitItems(part.items, maxBytes);
        if (!text) return;
        const repository = isBound ? binding.repository : observed;
        sources.push({
            id: partIds[index]!,
            sessionId: header.id,
            cwd: canonicalCwd(header.cwd),
            file,
            leafId,
            updatedAtMs,
            fingerprint: digest(JSON.stringify({ version: 4, leafId, text })),
            text,
            ...(parts.length > 1
                ? { part: { number: index + 1, isLatest: !part.end } }
                : {}),
            partIds,
            ...(options.fileSizeBytes !== undefined &&
            options.fileModifiedAtMs !== undefined
                ? {
                      fileSizeBytes: options.fileSizeBytes,
                      fileModifiedAtMs: options.fileModifiedAtMs,
                  }
                : {}),
            ...(repository ? { repository } : {}),
        });
    });
    return sources.reverse();
}
/** The current session's parts, latest first. */
export function currentSources(
    manager: ExtensionContext["sessionManager"],
    maxBytes: number,
    nowMs = Date.now(),
): RolloutSource[] {
    const header = manager.getHeader();
    if (!header) return [];
    return sessionSources(
        header,
        manager.getSessionFile() ?? "",
        maxBytes,
        manager.getBranch(),
        (id) => manager.getEntry(id),
        nowMs,
    );
}
/** The latest part of the current session. */
export function currentSource(
    manager: ExtensionContext["sessionManager"],
    maxBytes: number,
    nowMs = Date.now(),
): RolloutSource | null {
    return currentSources(manager, maxBytes, nowMs)[0] ?? null;
}
const KEPT_CUSTOM_TYPES: ReadonlySet<string> = new Set([
    ORIGIN_ENTRY,
    RECALL_ENTRY,
]);
/** A session file's parts, latest first. */
export async function readSources(
    path: string,
    maxBytes: number,
    signal: AbortSignal,
    options: SourceOptions & {
        requireOrigin: boolean;
        isCwdExcluded?: (cwd: string) => boolean;
    },
): Promise<RolloutSource[]> {
    signal.throwIfAborted();
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    const session = await readSessionFile(
        path,
        signal,
        KEPT_CUSTOM_TYPES,
        (header) => !options.isCwdExcluded?.(header.cwd),
    );
    if (!session) return [];
    const { header, entries } = session;
    signal.throwIfAborted();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    let current = entries.at(-1);
    const branch: SessionEntry[] = [];
    while (current && !seen.has(current.id)) {
        seen.add(current.id);
        branch.push(current);
        current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    if (
        options.requireOrigin &&
        !branch.some(
            (entry) =>
                entry.type === "custom" &&
                entry.customType === ORIGIN_ENTRY &&
                (entry.data as { isInteractiveRoot?: boolean } | undefined)
                    ?.isInteractiveRoot === true,
        )
    )
        return [];
    return sessionSources(
        header,
        path,
        maxBytes,
        branch.reverse(),
        (id) => byId.get(id),
        stat.mtimeMs,
        {
            ...options,
            requireBinding: options.requireBinding ?? options.requireOrigin,
            // Taken before reading, so content appended meanwhile shows as a change.
            fileSizeBytes: stat.size,
            fileModifiedAtMs: stat.mtimeMs,
        },
    );
}
/** The latest part of a session file. */
export async function readSource(
    path: string,
    maxBytes: number,
    signal: AbortSignal,
    requireOrigin: boolean,
    expectedScope?: string,
    isCwdExcluded?: (cwd: string) => boolean,
): Promise<RolloutSource | null> {
    return (
        (
            await readSources(path, maxBytes, signal, {
                requireOrigin,
                expectedScope,
                isCwdExcluded,
            })
        )[0] ?? null
    );
}
/** Whether the session folder's current repository still places the source in the same scope. */
function hasSameScope(source: RolloutSource): boolean {
    const observed = observeRepository(source.cwd);
    const bound =
        source.repository && source.repository.binding !== "current_location"
            ? source.repository
            : undefined;
    if (bound && observed && bound.scope !== observed.scope) return false;
    const repository = bound ?? observed;
    return (
        sourceScope({
            cwd: source.cwd,
            ...(repository ? { repository } : {}),
        }) === sourceScope(source)
    );
}
export async function isSourceUnchanged(
    source: RolloutSource,
    signal: AbortSignal,
    maxBytes: number,
): Promise<boolean> {
    if (!source.file) return true;
    const file = resolve(source.file);
    if (source.fileSizeBytes !== undefined) {
        signal.throwIfAborted();
        const stat = await lstat(file);
        // Session files only grow, so an unchanged size and mtime mean unchanged content.
        if (
            stat.isFile() &&
            !stat.isSymbolicLink() &&
            stat.size === source.fileSizeBytes &&
            stat.mtimeMs === source.fileModifiedAtMs
        )
            return hasSameScope(source);
    }
    const latest = await readSources(file, maxBytes, signal, {
        requireOrigin: false,
    });
    return isSameSource(
        latest.find((item) => item.id === source.id) ?? null,
        source,
    );
}
