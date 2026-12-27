import type {
    ContextWithSystemEvent,
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerTimeTools, timeToolNames, WorkClock } from "./clock.js";
import { PersistentRequest } from "./request.js";

const stateEntry = "pi-codex-persistent";
const continuationEntry = "pi-codex-persistent.continuation";
const astraId = "gpt-6.3-astra";
const openAIBaseUrl = "https://api.openai.com/v1";
type Route = "codex" | "openai";

function routeFor(ctx: ExtensionContext, model = ctx.model): Route | undefined {
    if (model?.id !== astraId) return;
    if (
        model.provider === "openai-codex" &&
        model.api === "openai-codex-responses"
    )
        return "codex";
    if (
        model.provider === "openai" &&
        model.api === "openai-responses" &&
        (model.baseUrl === openAIBaseUrl ||
            model.baseUrl === `${openAIBaseUrl}/`) &&
        !ctx.modelRegistry.isUsingOAuth(model)
    ) {
        return "openai";
    }
}

function isTimeTool(tool: { name: string }): boolean {
    return timeToolNames.includes(tool.name);
}

// Responses tool additions accumulate. A later removal alone cannot revoke a historical declaration.
function requestContext(
    { messages }: ContextWithSystemEvent,
    includeTimeTools: boolean,
) {
    let filtered: typeof messages | undefined;
    for (const [index, message] of messages.entries()) {
        if (
            message.role === "custom" &&
            message.customType === continuationEntry
        ) {
            filtered ??= messages.slice(0, index);
            continue;
        }
        if (
            includeTimeTools ||
            message.role !== "system" ||
            (!message.toolsAdded?.some(isTimeTool) &&
                !message.toolsRemoved?.some(isTimeTool))
        ) {
            filtered?.push(message);
            continue;
        }

        const next = { ...message };
        if (next.toolsAdded)
            next.toolsAdded = next.toolsAdded.filter(
                (tool) => !isTimeTool(tool),
            );
        if (next.toolsRemoved)
            next.toolsRemoved = next.toolsRemoved.filter(
                (tool) => !isTimeTool(tool),
            );
        filtered ??= messages.slice(0, index);
        filtered.push(next);
    }
    if (filtered) return { messages: filtered };
}

export default function persistent(pi: ExtensionAPI): void {
    const clock = new WorkClock();
    const request = new PersistentRequest();
    let isEnabled = false;
    let activeRoute: Route | undefined;

    registerTimeTools(pi, clock, () => activeRoute === "codex");

    function resetWork(route?: Route, tools = pi.getActiveTools()) {
        activeRoute = route;
        request.reset();
        if (route === "codex") clock.start();
        else clock.stop();

        const next =
            route === "codex"
                ? [
                      ...tools,
                      ...timeToolNames.filter((name) => !tools.includes(name)),
                  ]
                : tools.filter((name) => !timeToolNames.includes(name));
        if (next.length !== tools.length) pi.setActiveTools(next);
    }

    function restore(ctx: ExtensionContext) {
        resetWork();
        isEnabled = false;
        for (const entry of ctx.sessionManager.getBranch()) {
            if (
                entry.type === "custom" &&
                entry.customType === stateEntry &&
                typeof entry.data === "boolean"
            ) {
                isEnabled = entry.data;
            }
        }
    }

    pi.on("session_start", (_, ctx) => restore(ctx));
    pi.on("session_tree", (_, ctx) => restore(ctx));
    pi.on("session_compact", () => {
        if (activeRoute === "codex") request.resetWindow();
    });
    pi.on("session_shutdown", () => {
        isEnabled = false;
        resetWork();
    });
    pi.on("model_select", (event, ctx) => {
        if (activeRoute && activeRoute !== routeFor(ctx, event.model))
            resetWork();
    });
    pi.on("agent_settled", () => resetWork());
    pi.on("input", () => clock.interrupt());

    pi.registerCommand("persistent", {
        description: "Toggle persistent reasoning for GPT-6.3 Astra",
        async handler(args, ctx) {
            const option = args.trim();
            if (option !== "" && option !== "on" && option !== "off") {
                ctx.ui.notify("Usage: /persistent [on|off]", "warning");
                return;
            }
            const shouldEnable = option === "" ? !isEnabled : option === "on";
            if (shouldEnable && !routeFor(ctx)) {
                ctx.ui.notify(
                    "Persistent mode requires GPT-6.3 Astra with Codex or the OpenAI API.",
                    "warning",
                );
                return;
            }
            if (shouldEnable !== isEnabled) {
                pi.appendEntry(stateEntry, shouldEnable);
                isEnabled = shouldEnable;
                if (!isEnabled) resetWork();
            }
            ctx.ui.notify(
                `Persistent mode ${isEnabled ? "on" : "off"}.`,
                "info",
            );
        },
    });

    pi.on("before_agent_start", (event, ctx) => {
        const route =
            isEnabled && event.messageType === "user"
                ? routeFor(ctx)
                : undefined;
        resetWork(route, event.systemPromptOptions.selectedTools);
    });

    function currentRoute(ctx: ExtensionContext) {
        if (
            activeRoute &&
            !ctx.signal?.aborted &&
            activeRoute === routeFor(ctx)
        )
            return activeRoute;
    }

    pi.on("turn_end", (event, ctx) => {
        const { message } = event;
        if (
            currentRoute(ctx) !== "codex" ||
            event.outcome !== "completed" ||
            message.role !== "assistant" ||
            message.provider !== "openai-codex" ||
            message.model !== astraId ||
            message.stopReason !== "stop" ||
            message.endTurn !== false
        )
            return;
        if (event.context.canContinue) return { continue: true };

        // Pi cannot continue on a bare assistant message. Supply a boundary
        // only, never a fabricated user request. Omit it from model context.
        return {
            continue: true,
            entries: [
                ...event.entries,
                {
                    type: "custom_message" as const,
                    customType: continuationEntry,
                    content: [],
                    display: false,
                },
            ],
        };
    });
    pi.on("context_with_system", (event, ctx) =>
        requestContext(event, currentRoute(ctx) === "codex"),
    );
    pi.on("before_provider_request", ({ payload }, ctx) => {
        const route = currentRoute(ctx);
        if (
            !route ||
            !payload ||
            typeof payload !== "object" ||
            ("model" in payload && payload.model !== astraId)
        )
            return;
        const nowMs = Date.now();
        return request.transform(
            payload,
            route,
            route === "codex" ? clock.deadline(nowMs) : "",
            nowMs,
        );
    });
    pi.on("provider_stream_event", (event, ctx) => {
        if (
            activeRoute === "openai" &&
            !ctx.signal?.aborted &&
            event.provider === "openai" &&
            event.api === "openai-responses" &&
            event.model === astraId
        ) {
            request.observe(event.data);
        }
    });
}
