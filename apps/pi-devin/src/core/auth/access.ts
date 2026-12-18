import { Effect } from "effect";
import type { DevinError } from "../errors.ts";
import type { JsonObject, ModelInfo } from "../types.ts";
import { failWith } from "../validation.ts";

export function assertCanUseCli(status: JsonObject): Effect.Effect<void, DevinError> {
  if (status.canUseCli !== true) return failWith("Could not confirm that this account may use the CLI.");
  return Effect.void;
}

export function assertCanInfer(status: JsonObject, model: Pick<ModelInfo, "costTier">): Effect.Effect<void, DevinError> {
  if (status.canUseCli !== true) return assertCanUseCli(status);
  const isFreeTier = model.costTier === "MODEL_COST_TIER_FREE";
  if (!isFreeTier && (status.dailyQuotaRemainingPercent === 0 || status.weeklyQuotaRemainingPercent === 0)) return failWith("The reported quota is 0 and this model is not confirmed free, so no inference is run.");
  return Effect.void;
}
