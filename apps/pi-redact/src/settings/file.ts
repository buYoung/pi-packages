import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Data, Effect } from "effect";
import {
  parseSettingsDocument,
  type SettingsDocument,
  type SettingsScope,
  serializeSettingsDocument,
} from "./document.js";

export type SettingsFileState =
  | { readonly state: "missing" }
  | { readonly state: "valid"; readonly document: SettingsDocument }
  /** Problems name keys and indexes, never configured patterns or values. */
  | { readonly state: "invalid"; readonly problems: readonly string[] };

export class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function settingsIO<A>(operation: () => Promise<A>): Effect.Effect<A, SettingsError> {
  return Effect.tryPromise({
    try: operation,
    catch: (cause) => new SettingsError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });
}

export function isFile(path: string): Effect.Effect<boolean> {
  return settingsIO(() => stat(path)).pipe(
    Effect.map((info) => info.isFile()),
    Effect.catch(() => Effect.succeed(false)),
  );
}

/** Read one settings file. Diagnostics never expose JSON parser messages or configured values. */
export function readSettingsFileEffect(path: string, scope: SettingsScope): Effect.Effect<SettingsFileState> {
  return settingsIO(() => readFile(path, "utf8")).pipe(
    Effect.map((raw): SettingsFileState => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { state: "invalid", problems: ["is not valid JSON"] };
      }
      const { document, problems } = parseSettingsDocument(parsed, scope);
      return document ? { state: "valid", document } : { state: "invalid", problems };
    }),
    Effect.catch((error) =>
      Effect.succeed<SettingsFileState>(
        (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
          ? { state: "missing" }
          : { state: "invalid", problems: ["could not be read"] },
      ),
    ),
  );
}

/** Promise compatibility for existing consumers; extension workflows use the Effect operation. */
export function readSettingsFile(path: string, scope: SettingsScope): Promise<SettingsFileState> {
  return Effect.runPromise(readSettingsFileEffect(path, scope));
}

/** The non-terminal editor preserves raw JSON, including a malformed document the user can repair. */
export function readSettingsTextEffect(path: string): Effect.Effect<string> {
  return settingsIO(() => readFile(path, "utf8")).pipe(Effect.catch(() => Effect.succeed("{}\n")));
}

/**
 * Own the entire atomic replacement and temporary-file cleanup. Native rename cannot be
 * cancelled, so interruption waits for this transaction instead of racing its finalizer.
 */
export function writeSettingsFileEffect(
  path: string,
  scope: SettingsScope,
  document: SettingsDocument,
): Effect.Effect<void, SettingsError> {
  return Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => {
        const serialized = serializeSettingsDocument(document);
        const { problems } = parseSettingsDocument(JSON.parse(serialized), scope);
        if (problems.length) throw new Error(problems.join("; "));
        return serialized;
      },
      catch: (cause) => new SettingsError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
    });
    yield* settingsIO(() => mkdir(dirname(path), { recursive: true, mode: 0o700 }));
    yield* Effect.acquireUseRelease(
      Effect.sync(() => `${path}.${randomUUID()}.tmp`),
      (temporary) =>
        Effect.gen(function* () {
          yield* settingsIO(() => writeFile(temporary, text, { mode: 0o600 }));
          yield* settingsIO(() => rename(temporary, path));
        }),
      (temporary) => settingsIO(() => rm(temporary, { force: true })),
    );
  }).pipe(Effect.uninterruptible);
}

export function writeSettingsFile(path: string, scope: SettingsScope, document: SettingsDocument): Promise<void> {
  return Effect.runPromise(writeSettingsFileEffect(path, scope, document));
}
