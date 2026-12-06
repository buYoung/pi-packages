import { createHash } from "node:crypto";
import type { Credential } from "../../../core/types.ts";

// Hashes that identify a credential without keeping its token. Free of Effect, so the extension entry can use them before
// it loads the runtime.

export function credentialKey(credential: Credential): string {
  return createHash("sha256").update(credential.apiServerURL + "\0" + credential.sessionToken).digest("hex");
}

/** Endpoint mismatches are rejected separately by the model list scope. This only checks that the session came from OAuth. */
export function sessionKey(credential: Credential): string {
  return createHash("sha256").update(credential.sessionToken).digest("hex");
}

/** Scope of one credential on one endpoint. Credentials reaching here already carry a validated endpoint origin. */
export function catalogScope(credential: Credential): string {
  return createHash("sha256").update(credential.apiServerURL + "\0" + credential.sessionToken).digest("hex");
}
