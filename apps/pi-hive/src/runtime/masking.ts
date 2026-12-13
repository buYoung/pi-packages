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
