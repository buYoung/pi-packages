import {
    type AssistantMessage,
    clampThinkingLevel,
    getSupportedThinkingLevels,
    type ModelThinkingLevel,
    type ThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelChoice } from "../config.js";
import { MemoryFailure, type MemoryUsage } from "../failure.js";

export interface ModelReply {
    text: string;
    usage?: MemoryUsage;
}
export interface MemoryModel {
    /** A null model is the one selected for the main task. */
    validate?(model: ModelChoice | null): void | Promise<void>;
    complete(request: {
        stage: "extraction" | "consolidation";
        model: ModelChoice | null;
        system: string;
        input: string;
        maxOutputTokens: number;
        signal: AbortSignal;
    }): Promise<ModelReply>;
}
/** Codex's level for each stage when none is chosen: low to extract, medium to consolidate. */
export const STAGE_REASONING: Readonly<
    Record<"extraction" | "consolidation", ThinkingLevel>
> = { extraction: "low", consolidation: "medium" };
/**
 * The level a stage uses: the requested level, or the stage's level, moved to the nearest level
 * the model offers, as Pi does for a session. "off" sends none.
 */
export function stageReasoning(
    model: Parameters<typeof clampThinkingLevel>[0],
    stage: "extraction" | "consolidation",
    requested?: ModelThinkingLevel,
): ModelThinkingLevel {
    return clampThinkingLevel(model, requested ?? STAGE_REASONING[stage]);
}
export function piMemoryModel(ctx: ExtensionContext): MemoryModel {
    const resolveModel = (choice: ModelChoice | null) => {
        const model = choice
            ? ctx.modelRegistry.find(choice.provider, choice.id)
            : ctx.model;
        if (!model) throw new MemoryFailure("model_unavailable");
        if (
            choice?.reasoning &&
            !getSupportedThinkingLevels(model).includes(choice.reasoning)
        )
            throw new MemoryFailure("reasoning_unsupported");
        return model;
    };
    return {
        async validate(choice) {
            const model = resolveModel(choice);
            // Static credential-presence flags miss native-provider credential resolution.
            const auth = await ctx.modelRegistry.getApiKeyAndHeaders?.(model);
            if (auth && !auth.ok)
                throw new MemoryFailure("authentication_unavailable");
        },
        async complete(request) {
            request.signal.throwIfAborted();
            const model = resolveModel(request.model);
            // The current Pi model comes with the session's level, read from the same context.
            const reasoning = stageReasoning(
                model,
                request.stage,
                request.model ? request.model.reasoning : ctx.thinkingLevel,
            );
            let response: AssistantMessage;
            try {
                response = await ctx.modelRegistry
                    .streamSimple(
                        model,
                        {
                            systemPrompt: request.system,
                            messages: [
                                {
                                    role: "user",
                                    content: [
                                        { type: "text", text: request.input },
                                    ],
                                    timestamp: 0,
                                },
                            ],
                        },
                        {
                            signal: request.signal,
                            sessionId: ctx.sessionManager.getSessionId(),
                            cacheRetention: "none",
                            // Background stages must not join or change the conversation's provider state.
                            disableContinuation: true,
                            maxTokens: request.maxOutputTokens,
                            reasoning:
                                reasoning === "off" ? undefined : reasoning,
                        },
                    )
                    .result();
            } catch {
                request.signal.throwIfAborted();
                throw new MemoryFailure("provider_error");
            }
            request.signal.throwIfAborted();
            if (response.stopReason !== "stop") {
                const code =
                    response.stopReason === "length"
                        ? "output_length"
                        : response.errorMessage?.includes(
                                "Stream ended without finish_reason",
                            )
                          ? "stream_incomplete"
                          : "provider_error";
                throw new MemoryFailure(code, response.usage);
            }
            return {
                text: response.content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("\n"),
                usage: response.usage,
            };
        },
    };
}
