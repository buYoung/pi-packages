import { createHash } from "node:crypto";
import { GuardError } from "./contracts.js";

export function canonicalJson(value: unknown): string {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
    )
        return JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value))
        return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (
        typeof value === "object" &&
        value !== null &&
        Object.getPrototypeOf(value) === Object.prototype
    ) {
        return `{${Object.keys(value)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
            )
            .join(",")}}`;
    }
    throw new GuardError("INVALID_JSON", "Expected finite JSON data");
}
export function digest(value: unknown): string {
    return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
export function immutable<T>(value: T): T {
    if (value && typeof value === "object") {
        for (const item of Object.values(value)) immutable(item);
        Object.freeze(value);
    }
    return value;
}
