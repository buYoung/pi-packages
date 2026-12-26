import type {
    BeforeProviderRequestEvent,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
    type FastConfig,
    isRecord,
    type ModelServiceTiers,
    type ServiceTier,
} from "./config.js";
import type { ServiceTierCatalog } from "./service-tier-catalog.js";

type FastContext = Pick<ExtensionContext, "model" | "modelRegistry">;

export interface FastState {
    desiredTier: ServiceTier;
    modelServiceTiers: ModelServiceTiers;
    active: boolean;
    hasExplicitStandard: boolean;
}

export interface PayloadInjection {
    at: string;
    model: string;
    tier: "priority" | "default" | "ultrafast";
}

/** Tracks user intent separately from whether the current model can apply it. */
export class FastController {
    private state: FastState = {
        desiredTier: "standard",
        modelServiceTiers: {},
        active: false,
        hasExplicitStandard: false,
    };
    private lastInjection: PayloadInjection | undefined;
    private currentTier: ServiceTier = "standard";
    // Saved-setting rollback must not revert a later memory-only session choice.
    private sessionTierOverride: ServiceTier | undefined;

    constructor(
        private readonly catalog: Pick<ServiceTierCatalog, "getTiers">,
        private readonly serviceTier = "priority" as const,
    ) {}

    get desiredTier(): ServiceTier {
        return this.state.desiredTier;
    }

    get sessionTier(): ServiceTier | undefined {
        return this.sessionTierOverride;
    }

    get active(): boolean {
        return this.state.active;
    }

    get lastPayloadInjection(): PayloadInjection | undefined {
        return this.lastInjection ? { ...this.lastInjection } : undefined;
    }

    getModelTier(model: string): ServiceTier | undefined {
        return this.state.modelServiceTiers[model] ?? undefined;
    }

    getEffectiveTier(ctx: FastContext): ServiceTier {
        return this.sessionTier ?? this.getSavedTier(ctx);
    }

    private modelOverride({ model }: FastContext) {
        return model && this.getModelTier(`${model.provider}/${model.id}`);
    }

    private getSavedTier(ctx: FastContext): ServiceTier {
        return this.modelOverride(ctx) ?? this.desiredTier;
    }

    snapshot(): FastState {
        return { ...this.state };
    }

    restore(state: FastState): void {
        this.state = { ...state };
    }

    initializeForSession(
        ctx: FastContext,
        cfg: FastConfig,
        forceFast: boolean,
    ): void {
        this.state = {
            desiredTier: forceFast ? "fast" : cfg.serviceTier,
            modelServiceTiers: { ...cfg.modelServiceTiers },
            active: false,
            hasExplicitStandard: !forceFast && cfg.hasExplicitStandard,
        };
        this.sessionTierOverride = undefined;
        this.lastInjection = undefined;
        this.currentTier = "standard";
        this.applyDesiredState(ctx, cfg);
    }

    supportsFast(ctx: FastContext, cfg: FastConfig): boolean {
        const model = ctx.model;
        if (!model) return false;
        return cfg.supportedModels
            ? cfg.supportedModels.includes(`${model.provider}/${model.id}`)
            : this.catalog.getTiers(model).has("fast");
    }

    supportsUltrafast(ctx: FastContext): boolean {
        const model = ctx.model;
        if (
            !model ||
            !this.catalog.getTiers(model).has("ultrafast") ||
            !ctx.modelRegistry.hasConfiguredAuth(model)
        )
            return false;
        try {
            const url = new URL(model.baseUrl);
            if (
                url.protocol !== "https:" ||
                (url.port !== "" && url.port !== "443") ||
                url.username ||
                url.password ||
                url.search ||
                url.hash
            )
                return false;
            const isUsingOAuth = ctx.modelRegistry.isUsingOAuth(model);
            if (
                model.provider === "openai-codex" &&
                model.api === "openai-codex-responses"
            )
                return (
                    isUsingOAuth &&
                    url.hostname === "chatgpt.com" &&
                    /^\/backend-api(?:\/codex(?:\/responses)?)?\/?$/.test(
                        url.pathname,
                    )
                );
            return (
                model.provider === "openai" &&
                model.api === "openai-responses" &&
                (url.hostname === "api.openai.com" ||
                    url.hostname === "us.api.openai.com" ||
                    (model.id === "gpt-6.1-sol" &&
                        url.hostname === "eu.api.openai.com")) &&
                /^\/v1\/?$/.test(url.pathname)
            );
        } catch {
            return false;
        }
    }

    availableTiers(ctx: FastContext, cfg: FastConfig): ServiceTier[] {
        const tiers: ServiceTier[] = ["standard"];
        if (this.supportsFast(ctx, cfg)) tiers.push("fast");
        if (this.supportsUltrafast(ctx)) tiers.push("ultrafast");
        return tiers.length > 1 ? tiers : [];
    }

    applyDesiredState(ctx: FastContext, cfg: FastConfig): boolean {
        const previous = this.state.active;
        const previousTier = this.currentTier;
        this.currentTier = this.getEffectiveTier(ctx);
        this.state.active = this.isTierActive(this.currentTier, ctx, cfg);
        return (
            previous !== this.state.active || previousTier !== this.currentTier
        );
    }

    private isTierActive(
        tier: ServiceTier,
        ctx: FastContext,
        cfg: FastConfig,
    ): boolean {
        return tier === "fast"
            ? this.supportsFast(ctx, cfg)
            : tier === "ultrafast"
              ? this.supportsUltrafast(ctx)
              : false;
    }

    setSessionTier(
        tier: ServiceTier | undefined,
        ctx: FastContext,
        cfg: FastConfig,
    ): void {
        this.sessionTierOverride = tier;
        this.applyDesiredState(ctx, cfg);
    }

    setDesired(tier: ServiceTier, ctx: FastContext, cfg: FastConfig): void {
        this.state.desiredTier = tier;
        this.state.hasExplicitStandard = tier === "standard";
        this.applyDesiredState(ctx, cfg);
    }

    setModelTier(
        model: string,
        tier: ServiceTier | null,
        ctx: FastContext,
        cfg: FastConfig,
    ): void {
        this.state.modelServiceTiers = {
            ...this.state.modelServiceTiers,
            [model]: tier,
        };
        this.applyDesiredState(ctx, cfg);
    }

    statusSegment(ctx: FastContext, cfg: FastConfig): string | undefined {
        this.applyDesiredState(ctx, cfg);
        if (!ctx.model) return undefined;
        if (this.sessionTier !== undefined)
            return `${ctx.model.id} ${this.currentTier} · session${!this.active && this.currentTier !== "standard" ? " (unsupported)" : ""}`;
        return this.active || this.modelOverride(ctx) === "standard"
            ? `${ctx.model.id} ${this.currentTier}`
            : undefined;
    }

    persistedState(
        ctx: FastContext,
        cfg: FastConfig,
    ): {
        serviceTier: ServiceTier;
        desiredActive: boolean;
        active: boolean;
    } {
        return {
            serviceTier: this.desiredTier,
            desiredActive: this.desiredTier !== "standard",
            active: this.isTierActive(this.getSavedTier(ctx), ctx, cfg),
        };
    }

    // Worker requests resolve their own tier without changing the parent status.
    payloadTier(
        ctx: FastContext,
        cfg: FastConfig,
    ): PayloadInjection["tier"] | undefined {
        if (!ctx.model) return undefined;
        const tier = this.getEffectiveTier(ctx);
        if (tier !== "standard") {
            if (!this.isTierActive(tier, ctx, cfg)) return undefined;
            return tier === "fast" ? this.serviceTier : "ultrafast";
        }

        const explicit =
            this.sessionTier === "standard" ||
            this.state.hasExplicitStandard ||
            this.modelOverride(ctx) === "standard";
        if (
            explicit &&
            (this.supportsFast(ctx, cfg) || this.supportsUltrafast(ctx))
        )
            return "default";
        return undefined;
    }

    injectProviderPayload(
        event: BeforeProviderRequestEvent,
        ctx: FastContext,
        cfg: FastConfig,
    ): Record<string, unknown> | undefined {
        const payload = event.payload;
        if (!isRecord(payload) || !ctx.model || payload.model !== ctx.model.id)
            return undefined;
        const tier = this.payloadTier(ctx, cfg);
        this.currentTier = this.getEffectiveTier(ctx);
        this.state.active = tier === this.serviceTier || tier === "ultrafast";
        if (!tier) return undefined;
        this.lastInjection = {
            at: new Date().toISOString(),
            model: `${ctx.model.provider}/${ctx.model.id}`,
            tier,
        };
        return { ...payload, service_tier: tier };
    }
}
