import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  return value as Record<string, unknown>;
}

export function string(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  return value;
}

export function parse(text: string) {
  return object(
    JSON.parse(
      text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, ""),
    ),
  );
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function bounded(value: string, length = 24000) {
  return value.length <= length ? value : `${value.slice(0, length / 2)}\n[...omitted...]\n${value.slice(-length / 2)}`;
}

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function hiveRoot() {
  return join(getAgentDir(), "hive");
}

export function stateRoot(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">) {
  return join(hiveRoot(), digest(JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()])));
}

export function atomicWrite(path: string, contents: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false };
}

export const text = { type: "string", minLength: 1 };
export const strings = { type: "array", items: text, minItems: 1 };
export function choices(...values: string[]) {
  return { type: "string", enum: values };
}
