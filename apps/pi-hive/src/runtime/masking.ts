import { createRedactor, REDACTION_MARKER } from "@buyong/redact";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorText } from "./values.ts";

export interface Mask {
  text(value: string, filePath?: string): string;
  json<T>(value: T): T;
}

const defaults = createRedactor();
export const builtin: Mask = {
  text: (value, filePath) => defaults.redactText(value, { filePath }),
  json: (value) => defaults.redactJson(value).value,
};

export function maskedError(mask: Mask, error: unknown) {
  try {
    return mask.text(errorText(error));
  } catch {
    return "Worker content withheld: masking failed.";
  }
}

export function hasMarker(value: string) {
  return value.includes(REDACTION_MARKER) || value.includes("{{REDACTED}}");
}

const MAX_DIAG_FIELDS = 4;
const MAX_DIAG_LINES = 8;
const MAX_DIAG_RULES = 6;
const MAX_DIAG_DEPTH = 16;

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function markerLines(text: string): number[] {
  const found = new Set<number>();
  for (const marker of [REDACTION_MARKER, "{{REDACTED}}"]) {
    let idx = text.indexOf(marker);
    while (idx !== -1) {
      found.add(lineNumberAt(text, idx));
      idx = text.indexOf(marker, idx + marker.length);
    }
  }
  return [...found];
}

function diffLines(raw: string, safe: string): number[] {
  const rawLines = raw.split("\n");
  const safeLines = safe.split("\n");
  const max = Math.max(rawLines.length, safeLines.length);
  const lines: number[] = [];
  for (let i = 0; i < max; i++) {
    if (rawLines[i] !== safeLines[i]) lines.push(i + 1);
  }
  return lines;
}

function diagnoseStringField(field: string, key: string | undefined, raw: string, safe: string): string | undefined {
  const changed = raw !== safe;
  const marked = hasMarker(raw);
  if (!changed && !marked) return undefined;
  const lines = new Set<number>();
  const rules = new Set<string>();
  const scan =
    key !== undefined && defaults.isSensitiveField(key) ? defaults.scanNamedValue(key, raw) : defaults.scan(raw);
  for (const detection of scan.detections) {
    lines.add(lineNumberAt(raw, detection.start));
    rules.add(detection.ruleId);
  }
  if (marked) {
    for (const line of markerLines(raw)) lines.add(line);
    rules.add("redaction_marker");
  }
  if (changed) {
    const builtinRendered = scan.render(raw);
    if (safe !== builtinRendered) {
      for (const line of diffLines(builtinRendered, safe)) lines.add(line);
      rules.add("session_rule");
    }
  }
  const sortedLines = [...lines].sort((a, b) => a - b);
  const shownLines = sortedLines.slice(0, MAX_DIAG_LINES);
  const extraLines = sortedLines.length - shownLines.length;
  const shownRules = [...rules].slice(0, MAX_DIAG_RULES);
  const extraRules = rules.size - shownRules.length;
  const linePart = shownLines.length
    ? ` ${shownLines.length === 1 && extraLines === 0 ? "line" : "lines"} ${shownLines.join(", ")}${extraLines > 0 ? ` (+${extraLines} more)` : ""}`
    : "";
  const rulePart = shownRules.length
    ? `: ${shownRules.join(", ")}${extraRules > 0 ? ` (+${extraRules} more)` : ""}`
    : "";
  return `${field}${linePart}${rulePart}`;
}

// Report only field paths, 1-indexed line numbers, and rule IDs — never matched values or source text.
export function diagnoseMaskedMutation(raw: Record<string, unknown>, safe: Record<string, unknown>): string {
  const base = "Cannot use a masked value in a mutation";
  try {
    const details: string[] = [];
    const visit = (path: string, key: string | undefined, a: unknown, b: unknown, depth: number) => {
      if (details.length >= MAX_DIAG_FIELDS || depth > MAX_DIAG_DEPTH) return;
      if (typeof a === "string") {
        const entry = diagnoseStringField(path || "input", key, a, typeof b === "string" ? b : "");
        if (entry) details.push(entry);
        return;
      }
      if (Array.isArray(a)) {
        const bArr = Array.isArray(b) ? b : [];
        for (let i = 0; i < a.length && details.length < MAX_DIAG_FIELDS; i++) {
          visit(`${path}[${i}]`, key, a[i], bArr[i], depth + 1);
        }
        return;
      }
      if (a && typeof a === "object") {
        const aObj = a as Record<string, unknown>;
        const bObj = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
        for (const [k, v] of Object.entries(aObj)) {
          if (details.length >= MAX_DIAG_FIELDS) break;
          visit(path ? `${path}.${k}` : k, k, v, bObj[k], depth + 1);
        }
      }
    };
    visit("", undefined, raw, safe, 0);
    return details.length ? `${base} (${details.join("; ")}).` : `${base}.`;
  } catch {
    return `${base}.`;
  }
}

// Query for a session-bound operation, never send source data or rule definitions over the bus.
export function sessionMask(pi: ExtensionAPI, ctx: ExtensionContext): Mask {
  const sessionId = ctx.sessionManager.getSessionId();
  let operation: (<T>(value: T, filePath?: string) => T) | undefined;
  const apply = <T>(value: T, filePath?: string): T => {
    if (!operation)
      pi.events.emit("pi-redact:worker-mask", {
        sessionId,
        provide: (fn: typeof operation) => {
          operation = fn;
        },
      });
    if (!operation) return value;
    try {
      return operation(value, filePath);
    } catch {
      throw new Error("Worker content withheld: masking failed.");
    }
  };
  return {
    text: (value, filePath) => builtin.text(apply(value, filePath), filePath),
    json: (value) => builtin.json(apply(value)),
  };
}
