/**
 * Ollama Cloud Provider Extension
 *
 * Registers Ollama Cloud as a model provider with a baked-in fallback catalog
 * and a native `refreshModels` callback that overlays live API updates.
 *
 * Setup:
 *   1. Get an API key from https://ollama.com
 *   2. Add to auth.json in the agent config dir (~/.pi/agent/auth.json, or set PI_CODING_AGENT_DIR):
 *      { "ollama-cloud": { "type": "api_key", "key": "your-key" } }
 *   3. Use /model or ctrl+l to select an Ollama Cloud model
 *
 * Two endpoints are used to build the model list:
 *   - GET  https://ollama.com/v1/models  -> list of model IDs
 *   - POST https://ollama.com/api/show   -> per-model details (capabilities, context length)
 *
 * Catalog behavior:
 *   - The baked-in GENERATED_MODELS list (via `npm run generate-models`) is the
 *     first-launch fallback when no persisted catalog exists.
 *   - On startup, /model open, and `pi update --models`, pi calls the
 *     `refreshModels` callback, which fetches the live catalog and persists it
 *     through pi's own FileModelsStore. Refresh is automatic.
 *
 * Only models with "tools" capability are registered.
 *
 * Accounts:
 *   - Pi's ollama-cloud credential is the `default` account; the /ollama settings panel adds
 *     more in ~/.pi/agent/ollama-cloud-accounts.json (auth.json format).
 *   - Each session keeps one account across restarts; new sessions take the next account
 *     in round-robin order. Usage-limit or rejected-key errors before a response starts
 *     move the session to the next account and resend the request. A model refused by the
 *     session's account is sent with another account without moving the session.
 *   - Sessions sharing a model runtime each keep their own account: requests are routed to
 *     the binding of the session whose `sessionId` they carry.
 *   - Accounts holding purchased credits stop before their included usage runs out.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAccountRouter } from "./accounts/router.ts";
import { createSessionAccountBinding } from "./accounts/session.ts";
import { GENERATED_MODELS } from "./generated/catalog.generated.ts";
import { createOllamaCatalog } from "./models/catalog.ts";
import { createAccountStreamSimple } from "./pi/account-stream.ts";
import { readEnvironmentSettings } from "./pi/config.ts";
import { registerSessionLifecycle } from "./pi/lifecycle.ts";
import { routeSessionBindings } from "./pi/session-routing.ts";
import { OLLAMA_BASE, warnIgnoredApiBase } from "./shared/endpoint.ts";

// Owned by this composition root and shared by every factory call (session) of this module instance, so
// refresh generations and memory-only state carry over; createOllamaCatalog keys services by agentDir path.
// Pi re-imports the extension on /reload, which starts a new instance.
let catalog: ReturnType<typeof createOllamaCatalog> | undefined;

export default async function (pi: ExtensionAPI) {
  warnIgnoredApiBase(process.env.OLLAMA_API_BASE);
  // Nothing here touches files or the network; stores load lazily on first use.
  const router = createAccountRouter();
  const binding = createSessionAccountBinding((customType, data) => pi.appendEntry(customType, data));
  const routes = routeSessionBindings(binding);
  pi.on("session_shutdown", () => routes.detach());
  catalog ??= createOllamaCatalog({
    failureRetryMs: readEnvironmentSettings().modelFailRetryMs,
    readApiKey: () => process.env.OLLAMA_API_KEY,
  });
  pi.registerProvider("ollama-cloud", {
    name: "Ollama Cloud",
    baseUrl: `${OLLAMA_BASE}/v1`,
    apiKey: "$OLLAMA_API_KEY",
    api: "openai-completions",
    models: GENERATED_MODELS,
    refreshModels: catalog.refresh,
    streamSimple: createAccountStreamSimple({ router, binding, bindingFor: routes.bindingFor }),
  });
  registerSessionLifecycle(pi, { router, binding });
}
