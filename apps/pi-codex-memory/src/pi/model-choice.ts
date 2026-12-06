import {
    getSupportedThinkingLevels,
    type ThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
    MEMORY_REASONING_LEVELS,
    type MemorySettings,
    type ModelChoice,
} from "../config.js";
import { STAGE_REASONING, stageReasoning } from "../pipeline/model.js";
import type { OptionMenu } from "./menus.js";

/** The width Pi gives its model list in /settings. */
const MODEL_LAYOUT = { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 46 };
function modelKey(model: Pick<ModelChoice, "provider" | "id">): string {
    return `${model.provider}/${model.id}`;
}
/** Pi's model label: `id [provider]`. */
function modelName(model: ModelChoice): string {
    const name = `${model.id} [${model.provider}]`;
    return model.reasoning ? `${name} · ${model.reasoning} reasoning` : name;
}
/** Whether two choices send conversations to the same model; a level alone does not change that. */
export function isSameModel(
    left: ModelChoice | null,
    right: ModelChoice | null,
) {
    return left?.provider === right?.provider && left?.id === right?.id;
}
/** The option and stored null that follow the model selected for the main task, as in Auto Review. */
const CURRENT_MODEL = "current";
type ModelStage = "extractModel" | "consolidateModel";
export type ModelRow = (typeof MODEL_ROWS)[number];
export const MODEL_ROWS: readonly {
    readonly key: ModelStage;
    readonly stage: "extraction" | "consolidation";
    readonly label: string;
    readonly description: string;
    readonly listDescription: string;
}[] = [
    {
        key: "extractModel",
        stage: "extraction",
        label: "Memory model",
        description:
            "The model that reads closed conversations and writes memories. Lists the models chosen in /scoped-models.",
        listDescription: "Reads closed conversations and writes memories.",
    },
    {
        key: "consolidateModel",
        stage: "consolidation",
        label: "Summary model",
        description:
            "The model that merges memories into the summary sent with each request. Lists the models chosen in /scoped-models.",
        listDescription:
            "Merges memories into the summary sent with each request.",
    },
];
/** Pi's descriptions of thinking levels in /settings. */
const THINKING_DESCRIPTIONS: Readonly<Record<ThinkingLevel, string>> = {
    minimal: "Very brief reasoning (~1k tokens)",
    low: "Light reasoning (~2k tokens)",
    medium: "Moderate reasoning (~8k tokens)",
    high: "Deep reasoning (~16k tokens)",
    xhigh: "Extra-high reasoning (~32k tokens)",
    max: "Maximum reasoning",
};
/** The level a stage uses with a model when none is chosen; the stage's own for an unknown model. */
function defaultLevel(
    model: Parameters<typeof stageReasoning>[0] | undefined,
    row: ModelRow,
) {
    return model
        ? stageReasoning(model, row.stage)
        : STAGE_REASONING[row.stage];
}
/** A row's value: the model with the level it uses, or the current Pi model. */
export function choiceName(
    ctx: ExtensionContext,
    row: ModelRow,
    choice: ModelChoice | null,
): string {
    if (!choice) return "Current Pi model";
    const level =
        choice.reasoning ??
        defaultLevel(ctx.modelRegistry.find(choice.provider, choice.id), row);
    return `${choice.id} [${choice.provider}] · ${level}`;
}
/** Where memory sends conversation copies, for confirmations. */
export function modelText(
    settings: MemorySettings,
    ctx: ExtensionContext,
): string {
    const describe = (choice: ModelChoice | null) => {
        if (choice) return modelName(choice);
        const model = ctx.model;
        return model
            ? `the current Pi model (now ${model.id} [${model.provider}])`
            : "the current Pi model";
    };
    const memory = describe(settings.extractModel),
        summary = describe(settings.consolidateModel);
    return memory === summary
        ? memory
        : `${memory} for memories and ${summary} for the summary`;
}
/** The models chosen in /scoped-models, as Pi's model picker lists them; every available model when none are. */
function memoryModels(ctx: ExtensionContext) {
    const available = ctx.modelRegistry
        .getAvailable()
        .map(({ provider, id }) => ({ provider, id }));
    const scoped = ctx.scopedModels ?? [];
    const models = scoped.length
        ? scoped
              .map(({ model }) => ({ provider: model.provider, id: model.id }))
              .filter((model) =>
                  available.some((item) => modelKey(item) === modelKey(model)),
              )
        : available;
    return models.filter(
        (model, index) =>
            models.findIndex((item) => modelKey(item) === modelKey(model)) ===
            index,
    );
}
/** Pi marks the current value of a short list with ✓ and aligns the others. */
function mark(label: string, isCurrent: boolean): string {
    return `${isCurrent ? "✓ " : "  "}${label}`;
}
/** The first list: the current Pi model, which completes the choice, or a model to pick a level for. */
export function modelOptions(
    ctx: ExtensionContext,
    row: ModelRow,
    choice: ModelChoice | null,
): OptionMenu {
    const current = choice ? modelKey(choice) : CURRENT_MODEL;
    // Pi's order: the current model first, then by provider, keeping each provider's order.
    const models = [...memoryModels(ctx)].sort((a, b) =>
        modelKey(a) === current
            ? -1
            : modelKey(b) === current
              ? 1
              : a.provider.localeCompare(b.provider),
    );
    return {
        title: row.label,
        description: row.listDescription,
        options: [
            {
                value: CURRENT_MODEL,
                label: mark("Use current Pi model", current === CURRENT_MODEL),
                description:
                    "Follow the model and thinking level selected for the main task.",
            },
            ...models.map((model) => ({
                value: modelKey(model),
                label: mark(model.id, modelKey(model) === current),
                hint: `[${model.provider}]`,
            })),
        ],
        preselect: current,
        isSearchable: models.length > 0,
        layout: MODEL_LAYOUT,
    };
}
/**
 * The second list for a picked model: the level it uses by default, then each level it offers. Its
 * values are whole stored choices.
 */
export function levelOptions(
    ctx: ExtensionContext,
    row: ModelRow,
    choice: ModelChoice | null,
    value: string,
): OptionMenu | undefined {
    if (value === CURRENT_MODEL) return undefined;
    const slash = value.indexOf("/");
    const picked = {
        provider: value.slice(0, slash),
        id: value.slice(slash + 1),
    };
    const model = ctx.modelRegistry.find(picked.provider, picked.id);
    const supported = model ? getSupportedThinkingLevels(model) : [];
    const levels = MEMORY_REASONING_LEVELS.filter((level) =>
        supported.includes(level),
    );
    const current =
        choice && isSameModel(choice, picked)
            ? (choice.reasoning ?? null)
            : undefined;
    const option = (level: ThinkingLevel | null) =>
        JSON.stringify(level ? { ...picked, reasoning: level } : picked);
    return {
        title: `Thinking level for ${picked.id} [${picked.provider}]`,
        description: `Default uses ${STAGE_REASONING[row.stage]} reasoning or the nearest level the model offers.`,
        options: [
            {
                value: option(null),
                label: mark(
                    `Default (${defaultLevel(model, row)})`,
                    current === null,
                ),
            },
            ...levels.map((level) => ({
                value: option(level),
                label: mark(level, level === current),
                description: THINKING_DESCRIPTIONS[level],
            })),
        ],
        preselect: current === undefined ? undefined : option(current),
    };
}
/** A choice from the last list picked: the current Pi model, or a model with its level. */
export function parseModel(value: string): ModelChoice | null {
    return value === CURRENT_MODEL ? null : (JSON.parse(value) as ModelChoice);
}
