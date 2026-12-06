import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerImageGenSettingsCommand } from "./settings/commands.js";
import { ImageGenSettingsStore } from "./settings/settings.js";
import { disableImageZoom, enableImageZoom } from "./terminal/image-zoom.js";
import {
    applyExposureDecision,
    createExposureState,
    hideImagegenSkill,
    latestBranchRecord,
} from "./tool/exposure.js";
import {
    createImageGenTool,
    IMAGE_GEN_TOOL_NAME,
    imageGenTool,
} from "./tool/tool.js";

export {
    MISSING_CREDENTIAL_MESSAGE,
    type OpenAiCredentials,
    resolveOpenAiCredentials,
} from "./backend/auth.js";
export type { ImageModel } from "./settings/settings.js";
export type {
    GifOptions,
    ImageBackground,
    ImageGenArguments,
    ImageRequestPlan,
} from "./tool/arguments.js";
export { parseImageGenArguments } from "./tool/arguments.js";
export {
    applyExposureDecision,
    EXPOSURE_ENTRY_TYPE,
    type ExposureRecord,
    IMAGEGEN_SKILL_NAME,
} from "./tool/exposure.js";
export {
    IMAGE_GEN_SCHEMA,
    IMAGE_GEN_TOOL_LABEL,
    IMAGE_GEN_TOOL_NAME,
    type ImageGenDetails,
    imageGenTool,
} from "./tool/tool.js";

/**
 * Pi extension entry: registers the Codex-compatible `image_gen` tool and gates its exposure
 * (and the bundled `imagegen` skill) on Pi's `openai-codex` login at session start and before each
 * user prompt (FDD §9.9, §9.10). Each session start re-registers the tool when the saved `gif`
 * setting changes whether its schema offers GIF output.
 */
const imageGenExtension: ExtensionFactory = (pi) => {
    pi.registerTool(imageGenTool);
    let isGifRegistered = false;
    registerImageGenSettingsCommand(pi);
    const state = createExposureState();
    pi.on("session_start", async (_event, ctx) => {
        state.hiddenByExtension = undefined;
        applyExposureDecision(pi, ctx, state);
        if (ctx.mode === "tui") enableImageZoom(IMAGE_GEN_TOOL_NAME);
        // Unreadable settings leave GIF output off here; execution reports the settings error.
        const isGifEnabled = await new ImageGenSettingsStore()
            .load()
            .then((settings) => settings.isGifEnabled)
            .catch(() => false);
        if (isGifEnabled !== isGifRegistered) {
            // Pi replaces a same-name tool and keeps its active or hidden state.
            pi.registerTool(createImageGenTool(isGifEnabled));
            isGifRegistered = isGifEnabled;
        }
    });
    pi.on("session_shutdown", () => {
        disableImageZoom();
    });
    pi.on("session_tree", (_event, ctx) => {
        // Do not carry a different branch's in-memory ownership into this branch.
        state.hiddenByExtension = latestBranchRecord(ctx);
        applyExposureDecision(pi, ctx, state);
    });
    pi.on("before_agent_start", (event, ctx) => {
        const isExposed = applyExposureDecision(pi, ctx, state);
        if (!isExposed) {
            hideImagegenSkill(event);
        }
    });
};

export default imageGenExtension;
