import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Action } from "./model.ts";
import { schema, string, text } from "./values.ts";

export type SearchToolName = "grep" | "find" | "ls";

type LocalPathResolver = (cwd: string, input: string) => string;

const DEFAULT_GREP_LIMIT = 100;
const MAX_GREP_LIMIT = 200;
const MAX_GREP_FILES = 5000;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_PATTERN_LENGTH = 500;
const MAX_LINE_CHARS = 500;
const BINARY_PROBE_BYTES = 8192;

const DEFAULT_FIND_LIMIT = 200;
const MAX_FIND_LIMIT = 500;
const MAX_FIND_ENTRIES = 10000;

const DEFAULT_LS_LIMIT = 200;
const MAX_LS_LIMIT = 500;

const MAX_OUTPUT_BYTES = 20 * 1024;
const MAX_BRACE_DEPTH = 4;
const SKIP_DIRS = new Set([".git", "node_modules"]);

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function defaultLocalPath(cwd: string, input: string): string {
  const target = resolve(cwd, input);
  if (/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(target)) {
    throw new Error("Use ordinary spaces in file paths; Pi normalizes Unicode spaces.");
  }
  let parent = target;
  while (!lstatSync(parent, { throwIfNoEntry: false }) && parent !== dirname(parent)) parent = dirname(parent);
  if (!isInside(cwd, target) || !isInside(realpathSync(cwd), realpathSync(parent))) {
    throw new Error("Path is outside this worker's workspace.");
  }
  return target;
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("limit must be a finite number.");
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function parseOptionalPath(value: unknown): string {
  if (value === undefined) return ".";
  if (typeof value !== "string") throw new Error("path must be a string.");
  return value.trim() ? value : ".";
}

function resolveExistingTarget(cwd: string, rawPath: string, resolveLocal: LocalPathResolver) {
  const realRoot = realpathSync(cwd);
  const target = resolveLocal(cwd, rawPath);
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (!entry) throw new Error(`Path not found: ${rawPath}`);
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    throw new Error(`Path not found: ${rawPath}`);
  }
  if (!isInside(realRoot, realTarget)) throw new Error("Path is outside this worker's workspace.");
  const stat = statSync(realTarget, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Path not found: ${rawPath}`);
  return { realRoot, target, realTarget, stat };
}

function escapeRegexChar(ch: string): string {
  return /[.+^$|()[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function findMatchingBrace(pattern: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function globToRegexSource(pattern: string, braceDepth = 0): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          out += "(?:.*/)?";
          i++;
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if (ch === "{" && braceDepth < MAX_BRACE_DEPTH) {
      const close = findMatchingBrace(pattern, i);
      if (close > i) {
        const alternatives = splitTopLevelCommas(pattern.slice(i + 1, close));
        out += `(?:${alternatives.map((part) => globToRegexSource(part, braceDepth + 1)).join("|")})`;
        i = close;
        continue;
      }
    }
    if (ch === "{" || ch === "}") {
      out += `\\${ch}`;
      continue;
    }
    out += escapeRegexChar(ch);
  }
  return out;
}

function compileGlob(raw: string): (relPath: string, name: string) => boolean {
  const trimmed = raw.trim().replace(/^\.\//, "");
  if (!trimmed) throw new Error("Glob pattern is required.");
  if (trimmed.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Glob pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`);
  }
  const hasSlash = trimmed.includes("/");
  const regex = new RegExp(`^${globToRegexSource(trimmed)}$`);
  return hasSlash ? (relPath) => regex.test(relPath) : (_relPath, name) => regex.test(name);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const end = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function formatLine(line: string): string {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  return clean.length <= MAX_LINE_CHARS ? clean : `${clean.slice(0, MAX_LINE_CHARS - 1)}…`;
}

function createGrepTool(cwd: string, resolveLocal: LocalPathResolver): Action {
  return {
    name: "grep",
    description:
      "Search UTF-8 file contents for a regex or literal pattern within the workspace. Returns path:line: text matches (default 100, max 200 matches, 20KB output cap). Skips binary files, files over 512KB, .git, and node_modules.",
    parameters: schema(
      {
        pattern: { ...text, description: "Search pattern (regex or literal string)." },
        path: { type: "string", description: "Directory or file to search (default: current directory)." },
        glob: {
          type: "string",
          description: "Filter files by glob pattern relative to path, e.g. '*.ts' or 'src/**/*.ts'.",
        },
        ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)." },
        literal: {
          type: "boolean",
          description: "Treat pattern as a literal string instead of regex (default: false).",
        },
        limit: { type: "number", description: "Maximum number of matches to return (default: 100, max: 200)." },
      },
      ["pattern"],
    ),
    async run(input, signal) {
      signal.throwIfAborted();
      const pattern = string(input.pattern, "pattern");
      if (pattern.length > MAX_PATTERN_LENGTH) {
        throw new Error(`Pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`);
      }
      const ignoreCase = input.ignoreCase === true;
      const literal = input.literal === true;
      const limit = clampLimit(input.limit, DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT);
      const rawPath = parseOptionalPath(input.path);
      const globMatcher = typeof input.glob === "string" && input.glob.trim() ? compileGlob(input.glob) : undefined;

      let matchesLine: (line: string) => boolean;
      if (literal) {
        const needle = ignoreCase ? pattern.toLowerCase() : pattern;
        matchesLine = ignoreCase ? (line) => line.toLowerCase().includes(needle) : (line) => line.includes(needle);
      } else {
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, ignoreCase ? "i" : "");
        } catch (error) {
          throw new Error(`Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`);
        }
        matchesLine = (line) => regex.test(line);
      }

      const { realRoot, realTarget, stat } = resolveExistingTarget(cwd, rawPath, resolveLocal);
      const matches: string[] = [];
      let outputBytes = 0;
      let scannedFiles = 0;
      let limitReached = false;
      let bytesReached = false;
      let filesCapReached = false;

      const scanFile = (realFile: string, relToCwd: string): boolean => {
        if (scannedFiles >= MAX_GREP_FILES) {
          filesCapReached = true;
          return false;
        }
        scannedFiles++;
        let fileStat: ReturnType<typeof statSync>;
        try {
          fileStat = statSync(realFile);
        } catch {
          return true;
        }
        if (!fileStat.isFile() || fileStat.size > MAX_GREP_FILE_BYTES) return true;
        let buf: Buffer;
        try {
          buf = readFileSync(realFile);
        } catch {
          return true;
        }
        if (isBinaryBuffer(buf)) return true;
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (i % 256 === 0) signal.throwIfAborted();
          const line = lines[i];
          if (!matchesLine(line)) continue;
          const formatted = `${relToCwd}:${i + 1}: ${formatLine(line)}`;
          const addedBytes = Buffer.byteLength(formatted, "utf8") + (matches.length ? 1 : 0);
          if (matches.length > 0 && outputBytes + addedBytes > MAX_OUTPUT_BYTES) {
            bytesReached = true;
            return false;
          }
          matches.push(formatted);
          outputBytes += addedBytes;
          if (matches.length >= limit) {
            limitReached = true;
            return false;
          }
        }
        return true;
      };

      if (stat.isFile()) {
        scanFile(realTarget, toPosix(relative(realRoot, realTarget)));
      } else if (stat.isDirectory()) {
        const visitedDirs = new Set<string>([realTarget]);
        const walk = (realDir: string, relPrefix: string): boolean => {
          signal.throwIfAborted();
          let entries: Dirent[];
          try {
            entries = readdirSync(realDir, { withFileTypes: true });
          } catch {
            return true;
          }
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            signal.throwIfAborted();
            const { name } = entry;
            const entryPath = join(realDir, name);
            const lstat = lstatSync(entryPath, { throwIfNoEntry: false });
            if (!lstat) continue;
            let realEntry = entryPath;
            let entryStat = lstat;
            if (lstat.isSymbolicLink()) {
              try {
                realEntry = realpathSync(entryPath);
              } catch {
                continue;
              }
              if (!isInside(realRoot, realEntry)) continue;
              const resolvedStat = statSync(realEntry, { throwIfNoEntry: false });
              if (!resolvedStat) continue;
              entryStat = resolvedStat;
            }
            const relFromTarget = relPrefix ? `${relPrefix}/${name}` : name;
            if (entryStat.isDirectory()) {
              if (SKIP_DIRS.has(name)) continue;
              let canonicalDir = realEntry;
              try {
                canonicalDir = realpathSync(realEntry);
              } catch {
                continue;
              }
              if (!isInside(realRoot, canonicalDir) || visitedDirs.has(canonicalDir)) continue;
              visitedDirs.add(canonicalDir);
              if (!walk(canonicalDir, relFromTarget)) return false;
            } else if (entryStat.isFile()) {
              if (globMatcher && !globMatcher(relFromTarget, name)) continue;
              if (!scanFile(realEntry, toPosix(relative(realRoot, realEntry)))) return false;
            }
          }
          return true;
        };
        walk(realTarget, "");
      } else {
        throw new Error(`Unsupported file type: ${rawPath}`);
      }

      if (!matches.length) {
        return filesCapReached
          ? `No matches found (stopped after scanning ${MAX_GREP_FILES} files).`
          : "No matches found.";
      }
      const notes: string[] = [];
      if (limitReached) notes.push(`limit of ${limit} matches reached`);
      if (bytesReached) notes.push(`output capped at ${MAX_OUTPUT_BYTES / 1024}KB`);
      if (filesCapReached) notes.push(`stopped after scanning ${MAX_GREP_FILES} files`);
      return notes.length ? `${matches.join("\n")}\n[Truncated: ${notes.join("; ")}.]` : matches.join("\n");
    },
  };
}

function createFindTool(cwd: string, resolveLocal: LocalPathResolver): Action {
  return {
    name: "find",
    description:
      "Find files and directories by glob pattern within the workspace. Supports *, **, ?, and {a,b}. Returns paths relative to the search directory (default 200, max 500 results, 20KB output cap). Skips .git and node_modules.",
    parameters: schema(
      {
        pattern: {
          ...text,
          description:
            "Glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', matches basenames at any depth.",
        },
        path: { type: "string", description: "Directory to search in (default: current directory)." },
        limit: { type: "number", description: "Maximum number of results to return (default: 200, max: 500)." },
      },
      ["pattern"],
    ),
    async run(input, signal) {
      signal.throwIfAborted();
      const pattern = string(input.pattern, "pattern");
      const matcher = compileGlob(pattern);
      const limit = clampLimit(input.limit, DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT);
      const rawPath = parseOptionalPath(input.path);
      const { realRoot, realTarget, stat } = resolveExistingTarget(cwd, rawPath, resolveLocal);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${rawPath}`);

      const results: string[] = [];
      let outputBytes = 0;
      let scannedEntries = 0;
      let limitReached = false;
      let bytesReached = false;
      let entriesCapReached = false;
      const visitedDirs = new Set<string>([realTarget]);

      const recordMatch = (entry: string): boolean => {
        const addedBytes = Buffer.byteLength(entry, "utf8") + (results.length ? 1 : 0);
        if (results.length > 0 && outputBytes + addedBytes > MAX_OUTPUT_BYTES) {
          bytesReached = true;
          return false;
        }
        results.push(entry);
        outputBytes += addedBytes;
        if (results.length >= limit) {
          limitReached = true;
          return false;
        }
        return true;
      };

      const walk = (realDir: string, relPrefix: string): boolean => {
        signal.throwIfAborted();
        let entries: Dirent[];
        try {
          entries = readdirSync(realDir, { withFileTypes: true });
        } catch {
          return true;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (scannedEntries >= MAX_FIND_ENTRIES) {
            entriesCapReached = true;
            return false;
          }
          if (scannedEntries % 64 === 0) signal.throwIfAborted();
          scannedEntries++;
          const { name } = entry;
          const entryPath = join(realDir, name);
          const lstat = lstatSync(entryPath, { throwIfNoEntry: false });
          if (!lstat) continue;
          let realEntry = entryPath;
          let entryStat = lstat;
          if (lstat.isSymbolicLink()) {
            try {
              realEntry = realpathSync(entryPath);
            } catch {
              continue;
            }
            if (!isInside(realRoot, realEntry)) continue;
            const resolvedStat = statSync(realEntry, { throwIfNoEntry: false });
            if (!resolvedStat) continue;
            entryStat = resolvedStat;
          }
          const relFromTarget = relPrefix ? `${relPrefix}/${name}` : name;
          if (entryStat.isDirectory()) {
            if (SKIP_DIRS.has(name)) continue;
            let canonicalDir = realEntry;
            try {
              canonicalDir = realpathSync(realEntry);
            } catch {
              continue;
            }
            if (!isInside(realRoot, canonicalDir) || visitedDirs.has(canonicalDir)) continue;
            visitedDirs.add(canonicalDir);
            if (matcher(relFromTarget, name) && !recordMatch(`${relFromTarget}/`)) return false;
            if (!walk(canonicalDir, relFromTarget)) return false;
          } else if (entryStat.isFile()) {
            if (matcher(relFromTarget, name) && !recordMatch(relFromTarget)) return false;
          }
        }
        return true;
      };

      walk(realTarget, "");
      if (!results.length) {
        return entriesCapReached
          ? `No files found matching pattern (stopped after scanning ${MAX_FIND_ENTRIES} entries).`
          : "No files found matching pattern.";
      }
      const notes: string[] = [];
      if (limitReached) notes.push(`limit of ${limit} results reached`);
      if (bytesReached) notes.push(`output capped at ${MAX_OUTPUT_BYTES / 1024}KB`);
      if (entriesCapReached) notes.push(`stopped after scanning ${MAX_FIND_ENTRIES} entries`);
      return notes.length ? `${results.join("\n")}\n[Truncated: ${notes.join("; ")}.]` : results.join("\n");
    },
  };
}

function createLsTool(cwd: string, resolveLocal: LocalPathResolver): Action {
  return {
    name: "ls",
    description:
      "List directory entries within the workspace, sorted alphabetically with '/' suffix for directories (default 200, max 500 entries, 20KB output cap).",
    parameters: schema({
      path: { type: "string", description: "Directory to list (default: current directory)." },
      limit: { type: "number", description: "Maximum number of entries to return (default: 200, max: 500)." },
    }),
    async run(input, signal) {
      signal.throwIfAborted();
      const limit = clampLimit(input.limit, DEFAULT_LS_LIMIT, MAX_LS_LIMIT);
      const rawPath = parseOptionalPath(input.path);
      const { realRoot, realTarget, stat } = resolveExistingTarget(cwd, rawPath, resolveLocal);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${rawPath}`);

      const rawEntries = readdirSync(realTarget, { withFileTypes: true });
      const names = rawEntries
        .map((entry) => String(entry.name))
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));

      const results: string[] = [];
      let outputBytes = 0;
      let limitReached = false;
      let bytesReached = false;

      for (const name of names) {
        signal.throwIfAborted();
        const entryPath = join(realTarget, name);
        const lstat = lstatSync(entryPath, { throwIfNoEntry: false });
        if (!lstat) continue;
        let isDir = lstat.isDirectory();
        if (lstat.isSymbolicLink()) {
          let realEntry: string;
          try {
            realEntry = realpathSync(entryPath);
          } catch {
            continue;
          }
          if (!isInside(realRoot, realEntry)) continue;
          const targetStat = statSync(realEntry, { throwIfNoEntry: false });
          if (!targetStat) continue;
          isDir = targetStat.isDirectory();
        }
        const label = isDir ? `${name}/` : name;
        const addedBytes = Buffer.byteLength(label, "utf8") + (results.length ? 1 : 0);
        if (results.length > 0 && outputBytes + addedBytes > MAX_OUTPUT_BYTES) {
          bytesReached = true;
          break;
        }
        results.push(label);
        outputBytes += addedBytes;
        if (results.length >= limit) {
          if (results.length < names.length) limitReached = true;
          break;
        }
      }

      if (!results.length) return "(empty directory)";
      const notes: string[] = [];
      if (limitReached) notes.push(`limit of ${limit} entries reached`);
      if (bytesReached) notes.push(`output capped at ${MAX_OUTPUT_BYTES / 1024}KB`);
      return notes.length ? `${results.join("\n")}\n[Truncated: ${notes.join("; ")}.]` : results.join("\n");
    },
  };
}

export function fallbackSearchTools(
  cwd: string,
  missing: ReadonlySet<SearchToolName>,
  resolveLocal: LocalPathResolver = defaultLocalPath,
): Action[] {
  const result: Action[] = [];
  if (missing.has("grep")) result.push(createGrepTool(cwd, resolveLocal));
  if (missing.has("find")) result.push(createFindTool(cwd, resolveLocal));
  if (missing.has("ls")) result.push(createLsTool(cwd, resolveLocal));
  return result;
}
