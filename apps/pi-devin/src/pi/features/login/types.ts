import type { AuthInteraction, ModelAuth, OAuthCredential } from "@earendil-works/pi-ai";
import type { Effect } from "effect";
import type { DevinError, DevinFailure, RPCError } from "../../../core/errors.ts";

/** Pi's OAuth flows. Each call stops with the provider lifetime current when it started and with the caller's signal. */
export interface AccountLoginShape {
  readonly login: (interaction: AuthInteraction) => Effect.Effect<OAuthCredential, DevinFailure>;
  readonly refresh: (current: OAuthCredential, signal: AbortSignal) => Effect.Effect<OAuthCredential, DevinFailure>;
  readonly toAuth: (current: OAuthCredential) => Effect.Effect<ModelAuth, DevinError | RPCError>;
}
