import type { GifOptions, ImageRequestPlan } from "../tool/arguments.js";
import type { OpenAiCredentials } from "./auth.js";
import { boundErrorText } from "./error-output.js";
import { decodeImageResponse, type ImageResponse } from "./response.js";
import {
    classifyFetchError,
    readResponseText,
    retryAfterDeadline,
    runWithRetry,
    TransportError,
    throwIfAborted,
} from "./transport.js";

const MAX_ERROR_BODY_BYTES = 16 * 1024;
// Allows about 96 MiB of image bytes in base64, including a 4096×4096 RGBA PNG.
const MAX_SUCCESS_BODY_BYTES = 128 * 1024 * 1024;

/** A reference image prepared for `/images/edits`. */
export interface ReferenceImage {
    bytes: Uint8Array;
    mimeType: string;
    fileName: string;
}

/**
 * Failure of an image request. `message` is Codex's `ApiError` display text, to be prefixed
 * with `image generation failed: ` by the tool.
 */
export class ImageRequestError extends Error {
    constructor(message: string) {
        super(boundErrorText(message));
        this.name = "ImageRequestError";
    }
}

export interface ImagesClientOptions {
    /** Injected for tests; defaults to the global fetch. */
    fetch?: typeof fetch;
    /** Injected for tests; defaults to Math.random. */
    random?: () => number;
}

/**
 * Flattened `ImageOutput::Gif` (Codex `codex-api/src/images.rs`): `output_format` plus the set
 * controls as sibling fields, or nothing for still images.
 */
function outputFields(gif: GifOptions | undefined): Record<string, unknown> {
    if (gif === undefined) return {};
    const fields: Record<string, unknown> = { output_format: "gif" };
    if (gif.frame_count !== undefined) fields.frame_count = gif.frame_count;
    if (gif.frame_duration_ms !== undefined)
        fields.frame_duration_ms = gif.frame_duration_ms;
    return fields;
}

/** `ImageReference::Inline` data URL (`into_data_url` in Codex). */
function imageDataUrl(image: ReferenceImage): string {
    return `data:${image.mimeType};base64,${Buffer.from(image.bytes).toString("base64")}`;
}

/**
 * Images client for the ChatGPT Images backend: JSON `POST {baseUrl}/images/generations` and
 * `POST {baseUrl}/images/edits`, with Codex's request bodies, retry policy, and failure text
 * (`ImagesClient` in Codex `codex-api/src/endpoint/images.rs`).
 */
export class ImagesClient {
    private readonly fetchImpl: typeof fetch;
    private readonly random: () => number;

    constructor(
        private readonly credentials: OpenAiCredentials,
        options: ImagesClientOptions = {},
    ) {
        this.fetchImpl = options.fetch ?? fetch;
        this.random = options.random ?? Math.random;
    }

    async generate(
        plan: ImageRequestPlan,
        signal?: AbortSignal,
    ): Promise<ImageResponse> {
        const body = JSON.stringify({
            prompt: plan.prompt,
            ...outputFields(plan.gif),
            background: plan.background,
            model: plan.model,
            quality: plan.quality,
            size: plan.size,
        });
        return this.post(
            "images/generations",
            body,
            "image generation",
            signal,
        );
    }

    async edit(
        plan: ImageRequestPlan,
        images: readonly ReferenceImage[],
        signal?: AbortSignal,
    ): Promise<ImageResponse> {
        const body = JSON.stringify({
            images: images.map((image) => ({ image_url: imageDataUrl(image) })),
            prompt: plan.prompt,
            ...outputFields(plan.gif),
            background: plan.background,
            model: plan.model,
            quality: plan.quality,
            size: plan.size,
        });
        return this.post("images/edits", body, "image edit", signal);
    }

    private async post(
        path: string,
        body: string,
        operation: string,
        signal: AbortSignal | undefined,
    ): Promise<ImageResponse> {
        const url = `${this.credentials.baseUrl}/${path}`;
        let text: string;
        try {
            text = await runWithRetry(
                () => this.send(url, body, signal),
                this.random,
                signal,
            );
        } catch (error) {
            if (error instanceof TransportError) {
                throw new ImageRequestError(
                    this.redactErrorText(error.message),
                );
            }
            throw error;
        }
        try {
            const response = decodeImageResponse(text);
            return response;
        } catch (error) {
            const detail =
                error instanceof Error ? error.message : String(error);
            throw new ImageRequestError(
                `stream error: failed to decode ${operation} response: ${this.redactErrorText(detail)}`,
            );
        }
    }

    /** Prevents reflected credentials/account IDs from escaping through error bodies. */
    private redactErrorText(text: string): string {
        let redacted = text;
        const secrets = [this.credentials.apiKey];
        for (const [name, value] of Object.entries(this.credentials.headers)) {
            if (/auth|account[-_]id|api[-_]key|token|secret/i.test(name)) {
                secrets.push(value);
            }
        }
        for (const secret of secrets) {
            if (secret !== "") {
                redacted = redacted.replaceAll(secret, "[REDACTED]");
            }
        }
        return redacted;
    }

    /** One HTTP attempt: returns the success body text or throws `TransportError`. */
    private async send(
        url: string,
        body: string,
        signal: AbortSignal | undefined,
    ): Promise<string> {
        throwIfAborted(signal);
        let response: Response;
        try {
            const headers = new Headers(this.credentials.headers);
            headers.set("Content-Type", "application/json");
            headers.set("Authorization", `Bearer ${this.credentials.apiKey}`);
            response = await this.fetchImpl(url, {
                method: "POST",
                headers,
                body,
                signal,
            });
        } catch (error) {
            throwIfAborted(signal);
            throw new TransportError(classifyFetchError(error));
        }
        const receivedAtMs = Date.now();
        const maxBytes = response.ok
            ? MAX_SUCCESS_BODY_BYTES
            : MAX_ERROR_BODY_BYTES;
        let collected: { text: string; exceeded: boolean };
        try {
            collected = await readResponseText(response, maxBytes, signal);
        } catch (error) {
            throwIfAborted(signal);
            throw new TransportError(classifyFetchError(error));
        }
        if (!response.ok) {
            throw new TransportError({
                kind: "http",
                status: response.status,
                // A truncated body could expose part of a secret crossing the byte boundary.
                body: collected.exceeded
                    ? `[HTTP error body omitted: exceeds ${MAX_ERROR_BODY_BYTES} bytes]`
                    : this.redactErrorText(collected.text),
                retryAfterDeadlineMs: retryAfterDeadline(
                    response.headers.get("retry-after"),
                    receivedAtMs,
                ),
            });
        }
        if (collected.exceeded) {
            throw new ImageRequestError(
                `image response exceeds ${MAX_SUCCESS_BODY_BYTES} bytes`,
            );
        }
        return collected.text;
    }
}
