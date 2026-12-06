import { isValidImageBase64 } from "./image-data.js";

/** `ImageData` in Codex `codex-api/src/images.rs`. */
export interface ImageData {
    b64_json: string;
    generation_id?: string;
}

/** `ImageResponse` in Codex `codex-api/src/images.rs`. */
export interface ImageResponse {
    created: number;
    data: ImageData[];
    background?: "transparent" | "opaque" | "auto";
    quality?: "low" | "medium" | "high" | "auto";
    size?: string;
}

interface SerdeField {
    present: boolean;
    value: unknown;
}

function field(object: Record<string, unknown>, name: string): SerdeField {
    return { present: name in object, value: object[name] };
}

/** Mirrors serde's `Unexpected` display for a JSON value. */
function describeUnexpected(value: unknown): string {
    if (value === null) {
        return "null";
    }
    if (typeof value === "boolean") {
        return `boolean \`${value}\``;
    }
    if (typeof value === "number") {
        return Number.isInteger(value)
            ? `integer \`${value}\``
            : `floating point \`${value}\``;
    }
    if (typeof value === "string") {
        return `string ${JSON.stringify(value)}`;
    }
    if (Array.isArray(value)) {
        return "sequence";
    }
    return "map";
}

function decodeError(value: unknown, expected: string): Error {
    return new Error(
        `invalid type: ${describeUnexpected(value)}, expected ${expected}`,
    );
}

function expectEnum<T extends string>(
    name: string,
    value: unknown,
    variants: readonly T[],
): T | undefined {
    if (value === null || value === undefined) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw decodeError(value, `enum ${name}`);
    }
    if (!variants.includes(value as T)) {
        throw new Error(
            `unknown variant \`${value}\`, expected one of ${variants.map((variant) => `\`${variant}\``).join(", ")}`,
        );
    }
    return value as T;
}

function decodeImageData(value: unknown): ImageData {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw decodeError(value, "struct ImageData");
    }
    const object = value as Record<string, unknown>;
    const b64 = field(object, "b64_json");
    if (!b64.present) {
        throw new Error("missing field `b64_json`");
    }
    if (typeof b64.value !== "string") {
        throw decodeError(b64.value, "a string");
    }
    if (!isValidImageBase64(b64.value)) {
        throw new Error("invalid base64 image data");
    }
    const result: ImageData = { b64_json: b64.value };
    const generationId = field(object, "generation_id");
    if (generationId.present && generationId.value !== null) {
        if (typeof generationId.value !== "string") {
            throw decodeError(generationId.value, "a string");
        }
        result.generation_id = generationId.value;
    }
    return result;
}

/** Deserializes `ImageResponse` with serde's required/optional semantics and messages. */
export function decodeImageResponse(text: string): ImageResponse {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw decodeError(value, "struct ImageResponse");
    }
    const object = value as Record<string, unknown>;
    const created = field(object, "created");
    if (!created.present) {
        throw new Error("missing field `created`");
    }
    if (typeof created.value !== "number" || !Number.isInteger(created.value)) {
        throw decodeError(created.value, "u64");
    }
    if (created.value < 0) {
        throw new Error(
            `invalid value: integer \`${created.value}\`, expected u64`,
        );
    }
    const data = field(object, "data");
    if (!data.present) {
        throw new Error("missing field `data`");
    }
    if (!Array.isArray(data.value)) {
        throw decodeError(data.value, "a sequence");
    }
    const response: ImageResponse = {
        created: created.value,
        data: data.value.map(decodeImageData),
    };
    const background = expectEnum("ImageBackground", object.background, [
        "transparent",
        "opaque",
        "auto",
    ]);
    if (background !== undefined) {
        response.background = background;
    }
    const quality = expectEnum("ImageQuality", object.quality, [
        "low",
        "medium",
        "high",
        "auto",
    ]);
    if (quality !== undefined) {
        response.quality = quality;
    }
    if (object.size !== undefined && object.size !== null) {
        if (typeof object.size !== "string") {
            throw decodeError(object.size, "a string");
        }
        response.size = object.size;
    }
    return response;
}
