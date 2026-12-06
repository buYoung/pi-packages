import { closeSync, existsSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { privateDirectory } from "../safety.js";

/**
 * Version 2 splits long sessions into parts and builds a summary over several requests. Releases
 * before it accept only version 1, so they cannot open a database this one has opened and rewrite
 * its summaries.
 */
const SCHEMA_VERSION = 2;

/** The SQLite connection every part of the store shares: its schema, transactions and scope rows. */
export class StoreDatabase {
    private readonly database: DatabaseSync;
    private isClosed = false;
    constructor(root: string) {
        privateDirectory(root);
        const path = join(root, "state.sqlite");
        if (!existsSync(path)) {
            try {
                closeSync(openSync(path, "wx", 0o600));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                    throw error;
            }
        }
        if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile())
            throw new Error("Memory database must be a regular file.");
        this.database = new DatabaseSync(path);
        this.database.exec(`
            PRAGMA busy_timeout = 1000;
            PRAGMA journal_mode = DELETE;
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
            INSERT INTO schema_version SELECT ${SCHEMA_VERSION} WHERE NOT EXISTS (SELECT 1 FROM schema_version);
            UPDATE schema_version SET version = ${SCHEMA_VERSION} WHERE version = 1;
            CREATE TABLE IF NOT EXISTS scopes (
                scope TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
                generation INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '',
                consolidated_at INTEGER NOT NULL DEFAULT 0, inputs TEXT NOT NULL DEFAULT '{}');
            CREATE TABLE IF NOT EXISTS settings (scope TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS selections (cwd TEXT PRIMARY KEY, scope TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS records (scope TEXT NOT NULL, id TEXT NOT NULL,
                path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope, id), UNIQUE(scope, path));
            CREATE TABLE IF NOT EXISTS artifact_paths (scope TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(scope, path));
            CREATE TABLE IF NOT EXISTS tombstones (scope TEXT NOT NULL, source_id TEXT NOT NULL,
                PRIMARY KEY(scope, source_id));
            CREATE TABLE IF NOT EXISTS jobs (scope TEXT NOT NULL, key TEXT NOT NULL,
                fingerprint TEXT NOT NULL, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
                retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL, finished_at INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '', PRIMARY KEY(scope, key));
            CREATE TABLE IF NOT EXISTS usage (scope TEXT NOT NULL, day TEXT NOT NULL,
                calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
                PRIMARY KEY(scope, day));
            CREATE TABLE IF NOT EXISTS activity (scope TEXT NOT NULL, session_id TEXT NOT NULL,
                owner TEXT NOT NULL, busy INTEGER NOT NULL, expires_at INTEGER NOT NULL,
                PRIMARY KEY(scope, session_id, owner));
        `);
        const version = this.database
            .prepare("SELECT version FROM schema_version")
            .get() as { version: number };
        if (version.version !== SCHEMA_VERSION) {
            this.close();
            throw new Error("Unsupported memory database version.");
        }
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS repositories (scope TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS coordinators (scope TEXT PRIMARY KEY, owner TEXT NOT NULL,
                lease_until INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS epochs (scope TEXT PRIMARY KEY, value INTEGER NOT NULL,
                changed_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS repository_reads (source_scope TEXT NOT NULL, target_scope TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(source_scope, target_scope));
            CREATE TABLE IF NOT EXISTS scanned_files (scope TEXT NOT NULL, path TEXT NOT NULL,
                size INTEGER NOT NULL, modified_at REAL NOT NULL, epoch INTEGER NOT NULL,
                PRIMARY KEY(scope, path));
        `);
    }
    prepare(sql: string): StatementSync {
        return this.database.prepare(sql);
    }
    close(): void {
        if (!this.isClosed) {
            this.isClosed = true;
            this.database.close();
        }
    }
    transaction<T>(run: () => T): T {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const result = run();
            this.database.exec("COMMIT");
            return result;
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }
    ensureScope(scope: string): void {
        if (!/^(global|(?:workspace|repository)-[a-f0-9]{24})$/.test(scope))
            throw new Error("Invalid memory scope.");
        this.database
            .prepare("INSERT OR IGNORE INTO scopes(scope) VALUES (?)")
            .run(scope);
    }
}
