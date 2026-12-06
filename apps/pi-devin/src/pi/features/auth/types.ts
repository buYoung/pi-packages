import type { Effect } from "effect";
import type { Credential } from "../../../core/types.ts";

export interface CredentialGuardShape {
  /**
   * Acts on a failure seen while using the credential. Only a confirmed authentication failure of the current generation
   * invalidates it; then its account record is forgotten and the running run stops with the same error. The credential file is never deleted.
   */
  readonly reportFailure: (credential: Credential, error: unknown, generation: number) => Effect.Effect<void>;
}
