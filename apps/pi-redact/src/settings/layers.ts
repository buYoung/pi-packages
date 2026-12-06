import { join } from "node:path";
import {
  createRedactor,
  formatIssue,
  type RedactionConfig,
  RedactionConfigError,
  type RedactionExceptionConfig,
  type RedactionRuleConfig,
  type Redactor,
} from "@buyong/redact";
import { Effect } from "effect";
import { EMPTY_SETTINGS_DOCUMENT, type SettingsDocument, type SettingsScope } from "./document.js";
import {
  isFile,
  readSettingsFileEffect,
  SettingsError,
  type SettingsFileState,
  writeSettingsFileEffect,
} from "./file.js";

export const SETTINGS_DIRECTORY = "pi-redact";
const SETTINGS_FILE = "settings.json";

export function globalSettingsPath(agentDir: string): string {
  return join(agentDir, SETTINGS_DIRECTORY, SETTINGS_FILE);
}

export function projectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", SETTINGS_DIRECTORY, SETTINGS_FILE);
}

export interface SettingsLocation {
  readonly agentDir: string;
  readonly cwd: string;
  readonly isProjectTrusted: boolean;
}

/** One settings file's validated contents and whether the current project may edit it. */
export interface CustomTarget {
  readonly scope: SettingsScope;
  readonly path: string;
  readonly file: SettingsFileState;
  readonly unavailableReason?: string;
}

export interface LoadedSettings {
  /** Built-in rules plus every valid settings layer. */
  readonly redactor: Redactor;
  /** Built-in rule ids the global settings turned off. */
  readonly disabledRules: readonly string[];
  /** The global default for masking; `true` unless the global file sets `enabled: false`. */
  readonly isEnabledByDefault: boolean;
  /** Settings files that contributed to the redactor. */
  readonly sources: readonly string[];
  /** Reasons a file was skipped. They name keys and indexes, never configured patterns or values. */
  readonly problems: readonly string[];
}

function unique<T>(values: readonly T[], keyOf: (value: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const value of values) byKey.set(keyOf(value), value);
  return [...byKey.values()];
}

/** Later layers add fields, exceptions, and entities, and replace rules that share an id. */
export function mergeRedactionConfigs(layers: readonly RedactionConfig[]): RedactionConfig {
  const all = <T>(pick: (layer: RedactionConfig) => readonly T[] | undefined) =>
    layers.flatMap((layer) => pick(layer) ?? []);
  return {
    sensitiveFields: unique(
      all((layer) => layer.sensitiveFields),
      (field) => field,
    ),
    rules: unique<RedactionRuleConfig>(
      all((layer) => layer.rules),
      (rule) => rule.id,
    ),
    exceptions: unique<RedactionExceptionConfig>(
      all((layer) => layer.exceptions),
      (exception) => `${exception.ruleId}\u0000${exception.value}`,
    ),
    piiEntities: unique(
      all((layer) => layer.piiEntities),
      (entity) => entity,
    ),
  };
}

/** Load valid layers in order; invalid input falls back to the existing built-in policy. */
export function loadSettingsEffect(options: SettingsLocation): Effect.Effect<LoadedSettings> {
  return Effect.gen(function* () {
    const problems: string[] = [];
    const sources: string[] = [];
    const layers: RedactionConfig[] = [];
    const paths: [string, SettingsScope][] = [[globalSettingsPath(options.agentDir), "global"]];
    const projectPath = projectSettingsPath(options.cwd);
    if (options.isProjectTrusted) paths.push([projectPath, "project"]);
    else if (yield* isFile(projectPath)) problems.push(`${projectPath}: ignored because the project is not trusted`);

    let isEnabledByDefault = true;
    let disabledRules: readonly string[] = [];
    for (const [path, scope] of paths) {
      const file = yield* readSettingsFileEffect(path, scope);
      if (file.state === "invalid") problems.push(...file.problems.map((problem) => `${path}: ${problem}`));
      if (file.state !== "valid") continue;
      layers.push(file.document.config);
      sources.push(path);
      if (scope === "global") {
        isEnabledByDefault = file.document.enabled;
        disabledRules = file.document.disabledRules;
      }
    }
    return yield* Effect.try({
      try: (): LoadedSettings => ({
        redactor: createRedactor(mergeRedactionConfigs(layers)),
        disabledRules,
        isEnabledByDefault,
        sources,
        problems,
      }),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          const issues =
            error instanceof RedactionConfigError ? error.issues.map(formatIssue) : ["could not be applied"];
          problems.push(...issues.map((issue) => `merged settings: ${issue}; using built-in rules`));
          return { redactor: createRedactor(), disabledRules: [], isEnabledByDefault, sources: [], problems };
        }),
      ),
    );
  });
}

export function loadSettings(options: SettingsLocation): Promise<LoadedSettings> {
  return Effect.runPromise(loadSettingsEffect(options));
}

export function customTargetsEffect(options: SettingsLocation): Effect.Effect<readonly CustomTarget[]> {
  return Effect.gen(function* () {
    const globalPath = globalSettingsPath(options.agentDir);
    const projectPath = projectSettingsPath(options.cwd);
    const globalFile = yield* readSettingsFileEffect(globalPath, "global");
    const projectFile = options.isProjectTrusted
      ? yield* readSettingsFileEffect(projectPath, "project")
      : { state: "missing" as const };
    return [
      { scope: "global", path: globalPath, file: globalFile },
      {
        scope: "project",
        path: projectPath,
        file: projectFile,
        ...(options.isProjectTrusted
          ? {}
          : { unavailableReason: "Trust this project in Pi (/trust) to edit its settings here." }),
      },
    ];
  });
}

export function setGlobalEnabledEffect(agentDir: string, isOn: boolean): Effect.Effect<void, SettingsError> {
  return Effect.gen(function* () {
    const path = globalSettingsPath(agentDir);
    const file = yield* readSettingsFileEffect(path, "global");
    if (file.state === "invalid")
      return yield* Effect.fail(
        new SettingsError({
          message: `${path} cannot be changed: ${file.problems.join("; ")}. Fix or delete it first.`,
        }),
      );
    const document = file.state === "valid" ? file.document : EMPTY_SETTINGS_DOCUMENT;
    yield* writeSettingsFileEffect(path, "global", { ...document, enabled: isOn });
  });
}

export function saveSettingsEffect(
  options: SettingsLocation,
  scope: SettingsScope,
  document: SettingsDocument,
): Effect.Effect<void, SettingsError> {
  return Effect.suspend(() => {
    if (scope === "project" && !options.isProjectTrusted)
      return Effect.fail(new SettingsError({ message: "Project settings apply only in a trusted project." }));
    const path = scope === "global" ? globalSettingsPath(options.agentDir) : projectSettingsPath(options.cwd);
    return writeSettingsFileEffect(path, scope, document);
  });
}
