import { Effect } from "effect";
import type { DevinError } from "../errors.ts";
import type { JsonObject, ModelInfo } from "../types.ts";
import { failWith } from "../validation.ts";

export function assertCanUseCli(status: JsonObject): Effect.Effect<void, DevinError> {
  if (status.canUseCli !== true) return failWith("Could not confirm that this account may use the CLI.");
  return Effect.void;
}

/** The catalog's free tier. A free tier that comes with a promotion the catalog reports lapses when that promotion ends. */
export function isFreeTier(model: Pick<ModelInfo, "costTier" | "promoEndsAtMs">, nowMs: number): boolean {
  return model.costTier === "MODEL_COST_TIER_FREE" && (model.promoEndsAtMs === undefined || nowMs < model.promoEndsAtMs);
}

export function assertCanInfer(status: JsonObject, model: Pick<ModelInfo, "costTier" | "promoEndsAtMs">, nowMs = Date.now()): Effect.Effect<void, DevinError> {
  if (status.canUseCli !== true) return assertCanUseCli(status);
  if (!isFreeTier(model, nowMs) && (status.dailyQuotaRemainingPercent === 0 || status.weeklyQuotaRemainingPercent === 0)) return failWith("The reported quota is 0 and this model is not confirmed free, so no inference is run.");
  return Effect.void;
}
