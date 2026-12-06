import { createMemoryMasker } from "../safety.js";
import { SessionActivity } from "./activity.js";
import { ArtifactPublisher } from "./artifacts.js";
import { JobCompletion } from "./completion.js";
import { StoreDatabase } from "./database.js";
import { SourceExclusions } from "./exclusions.js";
import { JobLedger } from "./jobs.js";
import { LegacyImport } from "./legacy-import.js";
import { MemoryRecords } from "./records.js";
import { RepositoryRegistry } from "./repository-registry.js";
import { ScopeConfig } from "./scope-config.js";

/**
 * SQLite is authoritative; Markdown is a private, disposable projection. Each part owns its tables
 * and shares one connection, so operations that span parts still run in one transaction.
 */
export class MemoryStore {
    readonly scopes: ScopeConfig;
    readonly repositories: RepositoryRegistry;
    readonly exclusions: SourceExclusions;
    readonly jobs: JobLedger;
    readonly artifacts: ArtifactPublisher;
    readonly records: MemoryRecords;
    readonly completion: JobCompletion;
    readonly legacy: LegacyImport;
    readonly activity: SessionActivity;
    private readonly database: StoreDatabase;
    constructor(readonly root: string) {
        const mask = createMemoryMasker();
        this.database = new StoreDatabase(root);
        this.scopes = new ScopeConfig(this.database);
        this.repositories = new RepositoryRegistry(this.database);
        this.exclusions = new SourceExclusions(this.database, this.scopes);
        this.jobs = new JobLedger(this.database, this.scopes, this.exclusions);
        this.artifacts = new ArtifactPublisher(this.database, root);
        this.records = new MemoryRecords(
            this.database,
            this.scopes,
            this.exclusions,
            this.artifacts,
            mask,
        );
        this.completion = new JobCompletion(
            this.database,
            this.jobs,
            this.exclusions,
            this.records,
            mask,
        );
        this.legacy = new LegacyImport(
            this.database,
            this.scopes,
            this.exclusions,
            this.jobs,
            this.records,
            mask,
        );
        this.activity = new SessionActivity(this.database);
    }
    close(): void {
        this.database.close();
    }
    status(scope: string): object {
        return {
            scope,
            root: this.artifacts.root(scope),
            settings: this.scopes.getSettings(scope),
            state: {
                ...this.records.state(scope),
                summary: undefined,
                inputs: undefined,
            },
            records: this.records.list(scope).length,
            truncatedRecords: this.records
                .list(scope)
                .filter((record) => (record.truncatedBytes ?? 0) > 0).length,
            normalizedRecords: this.records
                .list(scope)
                .filter((record) => record.wasNormalized).length,
            excludedSources: this.exclusions.count(scope),
            ...this.jobs.recent(scope),
        };
    }
}
