import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, privateDirectory } from "../safety.js";
import type { StoreDatabase } from "./database.js";
import { type MemoryRecord, recordSessionId } from "./memory-record.js";

/** The private, disposable Markdown copy of each scope's memories; SQLite stays authoritative. */
export class ArtifactPublisher {
    constructor(
        private readonly database: StoreDatabase,
        private readonly storeRoot: string,
    ) {}
    root(scope: string): string {
        if (!/^(global|(?:workspace|repository)-[a-f0-9]{24})$/.test(scope))
            throw new Error("Invalid memory scope.");
        return join(this.storeRoot, "scopes", scope);
    }
    document(record: MemoryRecord): string {
        const imported = record.importedFrom
            ? `imported_from_cwd: ${JSON.stringify(record.importedFrom.cwd)}\nimported_from_scope: ${record.importedFrom.scope}\n\n`
            : "";
        if (record.kind === "note") return imported + record.body;
        const repository = record.source?.repository;
        const context = repository
            ? `repository_scope: ${repository.scope}\nworktree_root: ${JSON.stringify(repository.worktreeRoot)}\ngit_branch_at_capture: ${JSON.stringify(repository.branchAtCapture)}\ngit_observed_at: ${new Date(repository.capturedAtMs).toISOString()}\nrepository_binding: ${repository.binding}\n`
            : "";
        const part = record.source?.part
            ? `conversation_part: ${record.source.part.number}${record.source.part.isLatest ? " (latest)" : ""}\n`
            : "";
        return `thread_id: ${record.source ? recordSessionId(record) : undefined}\ncwd: ${record.source?.cwd}\nsource_entry: ${record.source?.leafId}\nupdated_at: ${new Date(record.source?.updatedAtMs ?? 0).toISOString()}\n${part}${context}\n${imported}${record.body}`;
    }
    /**
     * Writes the scope's current records and summary. Called under the SQLite writer lock;
     * retrieval never trusts Markdown over the DB.
     */
    publish(
        scope: string,
        records: readonly MemoryRecord[],
        summary: string,
    ): void {
        privateDirectory(join(this.storeRoot, "scopes"));
        const root = this.root(scope);
        privateDirectory(root);
        privateDirectory(join(root, "extensions"));
        privateDirectory(join(root, "extensions", "ad_hoc"));
        const directories = ["rollout_summaries", "extensions/ad_hoc/notes"];
        for (const directory of directories)
            privateDirectory(join(root, directory));
        const expected = new Set(records.map((record) => record.path));
        const previous = this.database
            .prepare("SELECT path FROM artifact_paths WHERE scope = ?")
            .all(scope) as { path: string }[];
        for (const { path } of previous) {
            if (expected.has(path)) continue;
            if (
                !/^(rollout_summaries|extensions\/ad_hoc\/notes)\/[A-Za-z0-9_-]+\.md$/.test(
                    path,
                )
            )
                throw new Error("Unsafe memory artifact path.");
            const target = join(root, path);
            try {
                if (
                    lstatSync(target).isSymbolicLink() ||
                    !lstatSync(target).isFile()
                )
                    throw new Error("Unsafe memory artifact.");
                unlinkSync(target);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
            }
        }
        for (const record of records)
            atomicWrite(join(root, record.path), this.document(record));
        this.database
            .prepare("DELETE FROM artifact_paths WHERE scope = ?")
            .run(scope);
        for (const record of records)
            this.database
                .prepare("INSERT INTO artifact_paths(scope,path) VALUES (?,?)")
                .run(scope, record.path);
        atomicWrite(join(root, "memory_summary.md"), summary);
    }
}
