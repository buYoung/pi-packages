import type { Credential as HostCredential, ModelsPublication, RefreshModelsContext } from "@earendil-works/pi-ai";
import { Context, Deferred, Duration, Effect, Layer, Scheduler } from "effect";
import { isFreeTier } from "../../../core/auth/access.ts";
import { abortWith } from "../../../core/cancellation.ts";
import { toDevinFailure } from "../../../core/errors.ts";
import { modelIDForUID, projectModelVariants, resolveBackendSelection, type EffectiveThinkingLevel, type VariantProjection } from "../../../core/models/variants.ts";
import { endpoint } from "../../../core/protocol/endpoint.ts";
import type { Credential, ModelInfo } from "../../../core/types.ts";
import { failWith } from "../../../core/validation.ts";
import { ExtensionConfig } from "../../config.ts";
import { Accounts } from "../accounts/service.ts";
import { CredentialGuard } from "../auth/guard.ts";
import { catalogScope } from "../credentials/keys.ts";
import { AuthState } from "../credentials/state.ts";
import { ProviderLifetime } from "../lifetime/service.ts";
import { DisplaySettings, FusionSettings } from "../settings/service.ts";
import { UsageChanges } from "../usage/changes.ts";
import { isFusionModelID } from "./constants.ts";
import { fusionChoices } from "./fusion.ts";
import { isUsable, publicModelIDs } from "./ids.ts";
import { modelsFromProjection } from "./projection.ts";
import { RemoteCatalog } from "./remote.ts";
import { restoredCatalog } from "./restore.ts";
import { modelsInScope } from "./scope.ts";
import { isFresh, storedBy, storedCheckedAtMs } from "./stored.ts";
import type { DevinModel, ModelCatalogShape } from "./types.ts";

/** How long a request waits for the first refresh. Pi's offline restore takes well under a second. */
export const FIRST_REFRESH_WAIT_MS = 10_000;

/**
 * The only owner of the catalog query: when to look it up, what to restore from Pi's model store, and the list Pi shows.
 * State changes only inside a publication Pi accepted, so a cancelled or rejected refresh never changes the list.
 */
export class ModelCatalog extends Context.Service<ModelCatalog, ModelCatalogShape>()("pi-devin/ModelCatalog") {}

const publish = (context: RefreshModelsContext, publication: ModelsPublication) =>
  Effect.tryPromise({ try: () => context.publish(publication), catch: toDevinFailure });

export const ModelCatalogLive = Layer.effect(ModelCatalog, Effect.gen(function* () {
  const config = yield* ExtensionConfig;
  const auth = yield* AuthState;
  const guard = yield* CredentialGuard;
  const accounts = yield* Accounts;
  const remote = yield* RemoteCatalog;
  const fusionSettings = yield* FusionSettings;
  const displaySettings = yield* DisplaySettings;
  const changes = yield* UsageChanges;
  const lifetime = yield* ProviderLifetime;
  const now = config.now;

  // The stored list is shared by every Pi process that uses the lead's agent directory. Only the default list is stored,
  // without display filters or the sidekick-only exact list. It still holds every catalog config, so each process rebuilds its own list after restore.
  // A lead marks the list it stores with what it was built from, so the extension entry can show it before it loads.
  const build = (next: VariantProjection, credential: Credential, account: string | undefined, isForStorage = false) => Effect.gen(function* () {
    const fusion = config.isFusionChild ? false : yield* fusionSettings.read;
    const recommendedOnly = !isForStorage && !config.isFusionChild && (yield* displaySettings.read).recommendedOnly;
    const models = modelsFromProjection(next, credential, { fusion, recommendedOnly, listsAllExactModels: !isForStorage && config.isFusionChild, account });
    if (!isForStorage || fusion === false) return models;
    const mark = storedBy(fusion);
    return models.map((model) => ({ ...model, devin: { ...model.devin, storedBy: mark } }));
  });
  let models: DevinModel[] = [], projection: VariantProjection | undefined, scope: string | undefined, catalogAccount: string | undefined;
  let checkedAtMs = 0, endpointOverride: string | undefined, modelCredential: Credential | undefined, credentialScope: string | undefined;
  const clear = () => {
    models = []; projection = undefined; scope = undefined; catalogAccount = undefined; checkedAtMs = 0; modelCredential = undefined; credentialScope = undefined;
  };
  // Pi refreshes a provider it registers without waiting for it, so a session that starts in a model runtime other sessions
  // already use can send its first request before the list is restored. Such a request waits for the first refresh to end,
  // for a bounded time, so an instance no refresh reaches fails its request instead of leaving it unanswered.
  const firstRefresh = yield* Deferred.make<void>();
  const currentProjection = (credential: Credential) => Effect.gen(function* () {
    const hasRefreshed = projection ? true : yield* Deferred.await(firstRefresh).pipe(
      Effect.as(true), Effect.timeoutOrElse({ duration: Duration.millis(FIRST_REFRESH_WAIT_MS), orElse: () => Effect.succeed(false) }));
    if (!hasRefreshed) return yield* failWith("The Devin model list has not loaded. Refresh the model list and try again.");
    return !projection || scope !== catalogScope(credential)
      ? yield* failWith("No Devin model list matches the current account and endpoint. Refresh the model list.") : projection;
  });
  const fromHost = (credential: HostCredential | undefined) => credential?.type === "oauth" ? auth.fromHost(credential) : Effect.succeed(undefined);
  const effectiveCredential = (credential: HostCredential | undefined, baseUrl?: string) => Effect.flatMap(fromHost(credential), (resolved) => resolved
    ? Effect.map(endpoint(baseUrl ?? resolved.apiServerURL), (apiServerURL): Credential | undefined => ({ ...resolved, apiServerURL })) : Effect.succeed(undefined));
  const accountOf = (credential: Credential) => Effect.map(accounts.get(credential), (record) => record?.ownerHash);

  /** The exact public-ID-to-backend-variant rule used by inference. Keeping it here keeps status labels and requests in step. */
  const resolvePublicSelection = (current: VariantProjection, modelID: string, level: EffectiveThinkingLevel) => Effect.gen(function* () {
    let wanted = modelID;
    if (isFusionModelID(modelID)) {
      // Fusion lead requests use the same UID and thinking level as the selected lead group.
      const fusion = models.find((model) => model.id === modelID)?.devin.fusion;
      if (!fusion) return yield* failWith(`Fusion model unavailable: ${modelID}`);
      wanted = fusion.leadID;
    }
    const target = publicModelIDs(current).targets.get(wanted);
    if (!target) return yield* failWith(`Model or thinking level unavailable: ${modelID} (${level})`);
    return yield* resolveBackendSelection(current, "group" in target ? target.group.id : modelIDForUID(target.variant.model.id), level);
  });

  const costStateOf = (model: ModelInfo) => isFreeTier(model, now()) ? "free" as const
    : model.costTier === "MODEL_COST_TIER_LOW" || model.costTier === "MODEL_COST_TIER_MEDIUM" || model.costTier === "MODEL_COST_TIER_HIGH" ? "paid" as const : "unknown" as const;

  /** Only a confirmed 401 of the same sign-in generation invalidates the credential. */
  const fetchCatalog = (credential: Credential) => Effect.gen(function* () {
    const generation = yield* auth.generation;
    yield* auth.assertUsable(credential);
    return yield* remote.fetch(credential).pipe(Effect.tapError((error) => guard.reportFailure(credential, error, generation)));
  });

  /**
   * Publishes the stored catalog, or the change of credential scope, and returns the credential when the refresh may go on.
   * Pi supersedes a provider's refresh as soon as another one starts, and a process that waits on a superseded refresh
   * looks up models before the newer one finishes. This phase therefore reaches `publish` without yielding to the event loop.
   */
  const restore = (context: RefreshModelsContext) => Effect.gen(function* () {
    const credential = yield* effectiveCredential(context.credential, context.baseUrl);
    if (!credential) {
      yield* publish(context, { update: clear });
      return undefined;
    }
    const expectedScope = catalogScope(credential);
    // A bad cache is never used as run data, whatever is wrong with it. The current good state is kept.
    const restored = yield* restoredCatalog(context.stored, credential, yield* accountOf(credential)).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
    if (restored && (scope !== expectedScope || !projection || (context.stored?.checkedAt ?? 0) > checkedAtMs)) {
      const { projection: restoredProjection, account: restoredAccount, isSameSession } = restored;
      const restoredModels = yield* build(restoredProjection, credential, restoredAccount);
      const restoredAtMs = storedCheckedAtMs(context.stored, now());
      const accepted = yield* publish(context, {
        // A catalog reused for a new session of the same account is stored under the new session, so a restart restores it too.
        ...(isSameSession ? {} : { persist: { models: yield* build(restoredProjection, credential, restoredAccount, true), checkedAt: restoredAtMs } }),
        update: () => {
          projection = restoredProjection; models = restoredModels; scope = expectedScope; catalogAccount = restoredAccount; modelCredential = credential;
          checkedAtMs = restoredAtMs; endpointOverride = context.baseUrl; credentialScope = expectedScope;
        },
      });
      if (!accepted) return undefined;
    } else if (scope !== expectedScope || endpointOverride !== context.baseUrl || credentialScope !== expectedScope) {
      const accepted = yield* publish(context, { update: () => {
        if (scope !== expectedScope || endpointOverride !== context.baseUrl) clear();
        endpointOverride = context.baseUrl; credentialScope = expectedScope;
      } });
      if (!accepted) return undefined;
    }
    return credential;
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));

  const refresh = (context: RefreshModelsContext) => Effect.gen(function* () {
    const credential = yield* restore(context);
    if (!credential || !context.allowNetwork) return;
    const expectedScope = catalogScope(credential);
    if (!context.force && scope === expectedScope && projection && isFresh(checkedAtMs, now())) return;
    const catalog = yield* fetchCatalog(credential);
    const nextProjection = yield* projectModelVariants(catalog);
    // Known after an account check in this process, or carried over from this same session's catalog.
    const nextAccount = (yield* accountOf(credential)) ?? (scope === expectedScope ? catalogAccount : undefined);
    const nextModels = yield* build(nextProjection, credential, nextAccount);
    const checkedAt = now();
    if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) return yield* failWith("Invalid model cache check time.");
    yield* publish(context, {
      persist: { models: yield* build(nextProjection, credential, nextAccount, true), checkedAt },
      update: () => {
        projection = nextProjection; models = nextModels; scope = expectedScope; catalogAccount = nextAccount; modelCredential = credential;
        checkedAtMs = checkedAt; endpointOverride = context.baseUrl; credentialScope = expectedScope;
      },
    });
  });

  return {
    models: Effect.sync(() => models),
    unsupported: Effect.sync(() => projection?.unsupported ?? []),
    exactLevel: (uid) => Effect.sync(() => projection?.variants.find((variant) => variant.model.id === uid && isUsable(variant))?.level),
    fusionChoices: Effect.sync(() => projection && !config.isFusionChild ? fusionChoices(projection) : undefined),
    rebuild: Effect.suspend(() => projection && modelCredential
      ? Effect.map(build(projection, modelCredential, catalogAccount), (next) => { models = next; }) : Effect.void),
    currentScope: Effect.sync(() => credentialScope),
    invalidate: Effect.sync(clear),
    filter: (candidates, credential) => Effect.map(effectiveCredential(credential, endpointOverride), (resolved) => resolved ? modelsInScope(candidates, resolved) : [])
      .pipe(Effect.catchCause(() => Effect.succeed([]))),
    // Sign-in, logout and restores change the current credential, which decides whose quota is shown.
    // A refresh Pi superseded ends aborted, or, once it had finished before, finds its publication rejected; the newer one ends the wait.
    refresh: (context) => Effect.suspend(() => {
      let isRejected = false;
      const tracked: RefreshModelsContext = { ...context, publish: async (publication) => {
        const isAccepted = await context.publish(publication);
        if (!isAccepted) isRejected = true;
        return isAccepted;
      } };
      return Effect.flatMap(lifetime.current, (current) => current.guard(refresh(tracked)).pipe(abortWith(context.signal), Effect.ensuring(Effect.andThen(changes.publish,
        Effect.suspend(() => context.signal?.aborted || isRejected ? Effect.void : Deferred.succeed(firstRefresh, undefined))))));
    }),
    resolve: (modelID, level, credential) => Effect.flatMap(currentProjection(credential), (current) => resolvePublicSelection(current, modelID, level)),
    selectionCost: (modelID, level) => Effect.suspend(() => {
      if (!projection || !scope) return Effect.succeed("unknown" as const);
      return resolvePublicSelection(projection, modelID, level).pipe(
        Effect.map((selection) => costStateOf(selection.model)),
        Effect.catch(() => Effect.succeed("unknown" as const)),
      );
    }),
    resolveUID: (uid, credential) => Effect.gen(function* () {
      const current = yield* currentProjection(credential);
      const level = current.variants.find((variant) => variant.model.id === uid && isUsable(variant))?.level;
      if (!level) return yield* failWith(`Model UID unavailable: ${uid}`);
      return yield* resolveBackendSelection(current, modelIDForUID(uid), level);
    }),
  } satisfies ModelCatalogShape;
}));
