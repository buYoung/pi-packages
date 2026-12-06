import {
    type AgentToolUpdateCallback,
    convertToPng,
    type ExtensionAPI,
    type ExtensionToolContext,
    getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { resolveOpenAiCredentials } from "../backend/auth.js";
import {
    ImageRequestError,
    ImagesClient,
    type ReferenceImage,
} from "../backend/client.js";
import {
    collectRecentImages,
    loadReferenceImages,
    ReferenceImageError,
} from "../backend/reference-images.js";
import type { ImageResponse } from "../backend/response.js";
import {
    IMAGE_MODEL,
    type ImageGenSettings,
    ImageGenSettingsStore,
} from "../settings/settings.js";
import {
    renderImageGenCall,
    renderImageGenResult,
} from "../terminal/render.js";
import {
    GIF_UNAVAILABLE_MESSAGE,
    type ImageRequestPlan,
    parseImageGenArguments,
} from "./arguments.js";
import { generatedImageFormat, saveGeneratedImage } from "./artifact.js";
import {
    IMAGE_GEN_DESCRIPTION,
    IMAGE_GEN_GIF_DESCRIPTION,
} from "./description.js";
import {
    detailsForPlan,
    errorResult,
    generatedImageResult,
    type ImageGenDetails,
} from "./result.js";

export const IMAGE_GEN_TOOL_NAME = "image_gen";
export const IMAGE_GEN_TOOL_LABEL = "Image generation";

type RegisteredToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];

/**
 * Schema the model sees, equal to what Codex sends for its imagegen tool: schemars output
 * reduced to the keywords Codex's tool-schema type keeps (FDD §9.2). Properties are in the
 * sorted order Codex's `BTreeMap` serializes. Limits are enforced in `prepareArguments`, not
 * here, so Pi's generic validation message is unreachable.
 */
export const IMAGE_GEN_SCHEMA = {
    type: "object",
    properties: {
        num_last_images_to_include: { type: ["integer", "null"] },
        prompt: { type: "string" },
        referenced_image_paths: {
            type: ["array", "null"],
            items: { type: "string" },
        },
        transparent_background: {
            type: "boolean",
            description:
                "Whether the output should have a transparent background. Defaults to false.",
        },
    },
    required: ["prompt"],
    additionalProperties: false,
} as const;

/**
 * `IMAGE_GEN_SCHEMA` plus the `gif` property Codex advertises when GIF output is on: schemars
 * output for `Option<GifOptions>` reduced the same way, so the documented ranges are omitted.
 */
export const IMAGE_GEN_GIF_SCHEMA = {
    ...IMAGE_GEN_SCHEMA,
    properties: {
        gif: {
            type: ["object", "null"],
            description:
                "Set this to create a simple looping GIF with 2–16 frames. Use {} for defaults.",
            properties: {
                frame_count: {
                    type: ["integer", "null"],
                    description: "Number of frames (2–16). Defaults to 9.",
                },
                frame_duration_ms: {
                    type: ["integer", "null"],
                    description:
                        "Duration of each frame in milliseconds (20–2000). Defaults to 200.",
                },
            },
        },
        ...IMAGE_GEN_SCHEMA.properties,
    },
} as const;

export type { ImageGenDetails };

const PROGRESS_TEXT = "Generating image…";
/** `X_CODEX_IMAGE_TURN_ID_HEADER` in Codex `ext/image-generation/src/backend.rs`. */
const IMAGE_TURN_ID_HEADER = "x-codex-image-turn-id";

/** Reference images for edit plans, resolved before any progress or network activity. */
async function collectReferenceImages(
    plan: ImageRequestPlan,
    ctx: ExtensionToolContext,
    signal: AbortSignal | undefined,
): Promise<ReferenceImage[]> {
    switch (plan.kind) {
        case "generate":
            return [];
        case "edit-paths":
            return loadReferenceImages(plan.paths, signal);
        case "edit-history":
            return collectRecentImages(ctx, plan.count);
    }
}

/** `handle_call` in Codex `tool.rs`, after the request plan is known. */
async function executeImageGen(
    toolCallId: string,
    plan: ImageRequestPlan,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<ImageGenDetails> | undefined,
    ctx: ExtensionToolContext,
) {
    signal?.throwIfAborted();
    const details = detailsForPlan(plan);
    let images: ReferenceImage[];
    try {
        images = await collectReferenceImages(plan, ctx, signal);
    } catch (error) {
        if (error instanceof ReferenceImageError) {
            return errorResult(error.message, details);
        }
        throw error;
    }
    signal?.throwIfAborted();
    onUpdate?.({ content: [{ type: "text", text: PROGRESS_TEXT }], details });
    const auth = await resolveOpenAiCredentials(ctx);
    if (!auth.ok) {
        return errorResult(auth.error, details);
    }
    signal?.throwIfAborted();
    const client = new ImagesClient({
        ...auth.credentials,
        headers: {
            ...auth.credentials.headers,
            [IMAGE_TURN_ID_HEADER]: toolCallId,
        },
    });
    let response: ImageResponse;
    try {
        response =
            plan.kind === "generate"
                ? await client.generate(plan, signal)
                : await client.edit(plan, images, signal);
    } catch (error) {
        if (error instanceof ImageRequestError) {
            return errorResult(
                `image generation failed: ${error.message}`,
                details,
            );
        }
        throw error;
    }
    const first = response.data[0];
    if (first === undefined) {
        return errorResult("image generation returned no image data", details);
    }
    signal?.throwIfAborted();
    const format = generatedImageFormat(first.b64_json);
    const savedPath = await saveGeneratedImage(
        getAgentDir(),
        ctx.sessionManager.getSessionId(),
        toolCallId,
        first.b64_json,
    );
    const base64Png =
        format === "png"
            ? first.b64_json
            : await gifStillPreview(first.b64_json, signal);
    if (base64Png === undefined && savedPath === undefined) {
        return errorResult(
            "image generation failed: the generated GIF could not be saved or previewed",
            details,
        );
    }
    return generatedImageResult(plan, format, base64Png, savedPath);
}

/**
 * First-frame PNG of a generated GIF for the model and the terminal, which take still images;
 * `undefined` when Pi's converter is unavailable or cannot decode it.
 */
async function gifStillPreview(
    base64Gif: string,
    signal: AbortSignal | undefined,
): Promise<string | undefined> {
    let preview: Awaited<ReturnType<typeof convertToPng>>;
    try {
        preview = await convertToPng(base64Gif.trim(), "image/gif");
    } catch {
        preview = null;
    }
    signal?.throwIfAborted();
    return preview?.mimeType === "image/png" ? preview.data : undefined;
}

/**
 * The `image_gen` definition for a session. With GIF output on, the schema gains `gif` and the
 * description gains Codex's GIF guidance; otherwise a `gif` argument is rejected while parsing.
 * Execution rereads settings and also rejects `gif` once the setting has been turned off.
 */
export function createImageGenTool(
    isGifEnabled: boolean,
): RegisteredToolDefinition {
    return {
        name: IMAGE_GEN_TOOL_NAME,
        label: IMAGE_GEN_TOOL_LABEL,
        description: isGifEnabled
            ? IMAGE_GEN_GIF_DESCRIPTION
            : IMAGE_GEN_DESCRIPTION,
        parameters: (isGifEnabled
            ? IMAGE_GEN_GIF_SCHEMA
            : IMAGE_GEN_SCHEMA) as unknown as RegisteredToolDefinition["parameters"],
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            openWorldHint: true,
        },
        prepareArguments: (args) =>
            parseImageGenArguments(args, IMAGE_MODEL, isGifEnabled).arguments,
        renderCall: renderImageGenCall,
        renderResult: renderImageGenResult,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const { plan } = parseImageGenArguments(
                params,
                IMAGE_MODEL,
                isGifEnabled,
            );
            signal?.throwIfAborted();
            let settings: ImageGenSettings;
            try {
                settings = await new ImageGenSettingsStore().load();
            } catch (error) {
                signal?.throwIfAborted();
                return errorResult(
                    `image generation failed: unable to load model settings: ${error instanceof Error ? error.message : String(error)}`,
                    detailsForPlan(plan),
                );
            }
            if (plan.gif !== undefined && !settings.isGifEnabled) {
                return errorResult(
                    GIF_UNAVAILABLE_MESSAGE,
                    detailsForPlan(plan),
                );
            }
            plan.model = settings.model;
            return executeImageGen(toolCallId, plan, signal, onUpdate, ctx);
        },
    };
}

/** The definition registered at load, before session settings are read: GIF output off. */
export const imageGenTool: RegisteredToolDefinition = createImageGenTool(false);
