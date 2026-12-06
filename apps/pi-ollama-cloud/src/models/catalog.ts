import { join } from "node:path";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { getAgentDir, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { createCatalogDiagnosticsStore } from "./catalog-diagnostics.ts";
import { type CatalogOptions, createCatalogService } from "./catalog-service.ts";

/** Keeps one catalog service per diagnostics path; the agent directory is resolved on every call. */
export function createOllamaCatalog(options: Pick<CatalogOptions, "failureRetryMs" | "readApiKey"> = {}) {
  let active: { path: string; service: ReturnType<typeof createCatalogService> } | undefined;
  function currentCatalog() {
    const path = join(getAgentDir(), "cache", "pi-ollama-cloud", "catalog-state.json");
    if (active?.path !== path)
      active = {
        path,
        service: createCatalogService({ ...options, diagnostics: createCatalogDiagnosticsStore(path) }),
      };
    return active.service;
  }
  return {
    /** Pi calls restore before auth; only a resolved credential enables its network phase. */
    async refresh(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
      return currentCatalog().refresh(context);
    },
    getDiagnostics() {
      return currentCatalog().getDiagnostics();
    },
  };
}
