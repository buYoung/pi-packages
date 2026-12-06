import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MemorySettings } from "../config.js";
import { isSourceEligible } from "../config.js";
import type { RolloutSource } from "../store/memory-record.js";
import { readSources } from "./session-sources.js";

export interface ScannedFile {
    path: string;
    sizeBytes: number;
    modifiedAtMs: number;
    /** The file's parts that this scan returned, including ones another file also holds. */
    sources: readonly RolloutSource[];
}
/**
 * Keeps the parts read from each session file until the file changes, so a file whose work is
 * pending is not parsed again on every scan. Owned by one Pi session's memory runtime.
 */
export class SourceCache {
    readonly #files = new Map<
        string,
        {
            key: string;
            sizeBytes: number;
            modifiedAtMs: number;
            sources: RolloutSource[];
        }
    >();
    get(
        path: string,
        key: string,
        sizeBytes: number,
        modifiedAtMs: number,
    ): RolloutSource[] | undefined {
        const file = this.#files.get(path);
        return file?.key === key &&
            file.sizeBytes === sizeBytes &&
            file.modifiedAtMs === modifiedAtMs
            ? file.sources
            : undefined;
    }
    set(
        path: string,
        key: string,
        sizeBytes: number,
        modifiedAtMs: number,
        sources: RolloutSource[],
    ): void {
        this.#files.set(path, { key, sizeBytes, modifiedAtMs, sources });
    }
    /** Forgets files the last scan did not consider. */
    retain(paths: ReadonlySet<string>): void {
        for (const path of this.#files.keys())
            if (!paths.has(path)) this.#files.delete(path);
    }
}
export async function scanSources(options: {
    agentDir: string;
    cwd: string;
    sessionDir: string;
    scope: string;
    settings: MemorySettings;
    signal: AbortSignal;
    nowMs: number;
    allowUnmarked?: boolean;
    /** Also parts no repository binding covers, attributed by the session folder's current repository. */
    allowUnbound?: boolean;
    sessionDirectories?: readonly string[];
    isCwdExcluded?: (cwd: string) => boolean;
    /** Skips parsing a session file that cannot have new work, judged from its path, mtime and size. */
    shouldRead?: (path: string, mtimeMs: number, sizeBytes: number) => boolean;
    /** Reports every session file read or reused from the cache, with the parts it returned. */
    onFile?: (file: ScannedFile) => void;
    cache?: SourceCache;
}): Promise<RolloutSource[]> {
    const { agentDir, sessionDir, scope, settings, signal, nowMs } = options;
    const directories = new Set([
        sessionDir,
        ...(options.sessionDirectories ?? []),
    ]);
    if (scope === "global") {
        const root = join(agentDir, "sessions");
        try {
            for (const entry of (
                await readdir(root, { withFileTypes: true })
            ).slice(0, 1000)) {
                if (entry.isDirectory() && !entry.isSymbolicLink())
                    directories.add(join(root, entry.name));
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    const candidates: {
        path: string;
        updatedAtMs: number;
        sizeBytes: number;
    }[] = [];
    for (const directory of directories) {
        signal.throwIfAborted();
        try {
            if ((await lstat(directory)).isSymbolicLink()) continue;
            for (const entry of (
                await readdir(directory, { withFileTypes: true })
            ).slice(0, 5000)) {
                if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
                const path = join(directory, entry.name);
                const stat = await lstat(path);
                if (
                    isSourceEligible(stat.mtimeMs, nowMs, settings) &&
                    (options.shouldRead?.(path, stat.mtimeMs, stat.size) ??
                        true)
                )
                    candidates.push({
                        path,
                        updatedAtMs: stat.mtimeMs,
                        sizeBytes: stat.size,
                    });
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    candidates.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const maxBytes = settings.maxInputBytes - 8192;
    const oldestPartMs = nowMs - settings.maxRolloutAgeDays * 86_400_000;
    const requireOrigin = !options.allowUnmarked;
    const requireBinding = requireOrigin && !options.allowUnbound;
    // The cutoff moves only forward, so parts read under an earlier one need only filtering again.
    const cacheKey = JSON.stringify([
        scope,
        requireOrigin,
        requireBinding,
        Number.isFinite(oldestPartMs),
        maxBytes,
    ]);
    const sources: RolloutSource[] = [];
    const seen = new Set<string>();
    const considered = new Set<string>();
    for (const candidate of candidates.slice(0, 5000)) {
        signal.throwIfAborted();
        considered.add(candidate.path);
        let read = options.cache?.get(
            candidate.path,
            cacheKey,
            candidate.sizeBytes,
            candidate.updatedAtMs,
        );
        if (!read) {
            try {
                read = await readSources(candidate.path, maxBytes, signal, {
                    requireOrigin,
                    requireBinding,
                    expectedScope: scope,
                    isCwdExcluded: options.isCwdExcluded,
                    oldestPartMs,
                });
            } catch (error) {
                // A session deleted after listing has no work.
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
                continue;
            }
            options.cache?.set(
                candidate.path,
                cacheKey,
                candidate.sizeBytes,
                candidate.updatedAtMs,
                read,
            );
        }
        const fileSources = read.filter(
            (source) =>
                !source.part ||
                source.part.isLatest ||
                source.updatedAtMs >= oldestPartMs,
        );
        options.onFile?.({
            path: candidate.path,
            sizeBytes: candidate.sizeBytes,
            modifiedAtMs: candidate.updatedAtMs,
            sources: fileSources,
        });
        for (const source of fileSources) {
            if (seen.has(source.id)) continue;
            seen.add(source.id);
            sources.push(source);
        }
    }
    options.cache?.retain(considered);
    return sources;
}
