import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Model, modelKey } from "../runtime/model.ts";
import { fileIn } from "../runtime/ownership.ts";
import { atomicWrite, hiveRoot, object } from "../runtime/values.ts";

export const groups = {
  Boost: {
    boost: "Default",
    "boost.coordinator": "Coordinator",
    "boost.worker": "Worker",
    "boost.improvement": "Improvement",
    "boost.verifier": "Verifier",
  },
  Swarm: { swarm: "Default", "swarm.worker": "Worker", "swarm.helper": "Helper", "swarm.verifier": "Verifier" },
  Teamwork: {
    teamwork: "Default",
    "teamwork.planning": "Planning",
    "teamwork.work": "Work",
    "teamwork.checks": "Checks",
    "teamwork.review": "Review",
    "teamwork.synthesis": "Synthesis",
  },
} as const;
export type Slot = keyof typeof groups.Boost | keyof typeof groups.Swarm | keyof typeof groups.Teamwork;
export type Scope = "Global" | "Project";
export interface Selection {
  model: Model;
  thinkingLevel?: ModelThinkingLevel;
}

// No scope means the current session model, not the provider's whole catalogue.
export function selectedModels(ctx: ExtensionContext) {
  const scoped = ctx.scopedModels?.length ? ctx.scopedModels.map((entry) => entry.model) : ctx.model ? [ctx.model] : [];
  return new Map(scoped.map((model) => [modelKey(model), model]));
}

function location(ctx: ExtensionContext, scope: Scope) {
  if (scope === "Global") return join(hiveRoot(), "models.json");
  if (!ctx.isProjectTrusted()) throw new Error("Project model settings require a trusted project.");
  return join(ctx.cwd, ".pi", "hive", "models.json");
}

function read(ctx: ExtensionContext, scope: Scope) {
  const path = location(ctx, scope);
  if (!lstatSync(path, { throwIfNoEntry: false })) return {};
  if (scope === "Project") fileIn(ctx.cwd, path);
  return object(JSON.parse(readFileSync(path, "utf8")));
}

// A picker may stay open while another session changes a different role.
export function saveSelection(ctx: ExtensionContext, scope: Scope, slot: Slot, choice?: Selection) {
  const path = location(ctx, scope);
  if (scope === "Project") fileIn(ctx.cwd, path);
  const settings: Record<string, unknown> = read(ctx, scope);
  if (choice) {
    const key = modelKey(choice.model);
    if (!selectedModels(ctx).has(key)) throw new Error("The selected model is no longer in scope.");
    settings[slot] = { model: key, thinkingLevel: choice.thinkingLevel };
  } else {
    if (!Object.hasOwn(settings, slot)) return;
    delete settings[slot];
  }
  atomicWrite(path, `${JSON.stringify(settings, null, 2)}\n`);
}

// Resolve saved model IDs once per run. Never expose or use stale out-of-scope choices.
export function preferences(ctx: ExtensionContext) {
  const allowed = selectedModels(ctx);
  function layer(scope: Scope) {
    const settings: Record<string, unknown> = read(ctx, scope);
    const choices = new Map<string, Selection>();
    for (const [slot, raw] of Object.entries(settings)) {
      if (!raw || typeof raw !== "object" || !("model" in raw) || typeof raw.model !== "string") continue;
      const model = allowed.get(raw.model);
      if (!model) continue;
      const level = "thinkingLevel" in raw ? raw.thinkingLevel : undefined;
      choices.set(slot, { model, thinkingLevel: getSupportedThinkingLevels(model).find((v) => v === level) });
    }
    return choices;
  }
  const global = layer("Global");
  const project = ctx.isProjectTrusted() ? layer("Project") : new Map<string, Selection>();
  const lookup = (choices: Map<string, Selection>, slot: Slot, mode: string) =>
    choices.get(slot) ?? (slot === "teamwork.checks" ? choices.get("teamwork.review") : undefined) ?? choices.get(mode);
  return {
    own: (scope: Scope, slot: Slot) => (scope === "Project" ? project : global).get(slot),
    resolve(slot: Slot, scope: Scope = "Project") {
      const [mode] = slot.split(".");
      return (scope === "Project" ? lookup(project, slot, mode) : undefined) ?? lookup(global, slot, mode);
    },
  };
}
