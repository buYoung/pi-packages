import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Effect } from "effect";
import { parseModelCatalog } from "../src/core/models/catalog.ts";
import { projectModelVariants } from "../src/core/models/variants.ts";

const [sourcePath, destination] = process.argv.slice(2);
if (!sourcePath || !destination) throw new Error("Usage: node verification/make-model-fixture.mjs <GetCliModelConfigs response.json> <fixture.json>");
const project = (catalog) => Effect.runSync(Effect.flatMap(parseModelCatalog(catalog), projectModelVariants));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const groupKey = (group) => JSON.stringify([group.family, group.dimensions]);

const bytes = await readFile(resolve(sourcePath));
const projection = project(JSON.parse(bytes.toString("utf8")));
const fixture = { clientModelConfigs: projection.variants.map((variant) => variant.config) };
const output = JSON.stringify(fixture, null, 2) + "\n";

// Groups of the replaced fixture whose level mappings the new catalog changes, for review before committing.
const previous = existsSync(resolve(destination)) ? project(JSON.parse(await readFile(resolve(destination), "utf8"))) : undefined;
const before = new Map((previous?.groups ?? []).map((group) => [groupKey(group), group]));
const changedMappings = projection.groups.flatMap((group) => {
  const old = before.get(groupKey(group));
  return old && JSON.stringify(old.mappings) !== JSON.stringify(group.mappings) ? [{ family: group.family, dimensions: group.dimensions, before: old.mappings, after: group.mappings }] : [];
});

await writeFile(resolve(destination), output);
const reasons = {};
for (const entry of projection.unsupported) reasons[entry.reason] = (reasons[entry.reason] ?? 0) + 1;
const result = {
  sourceSha256: hash(bytes), fixtureSha256: hash(output),
  models: projection.variants.length, groups: projection.groups.length,
  publishedGroups: projection.groups.filter((group) => group.canPublish).length,
  mapped: projection.variants.filter((variant) => variant.level !== undefined && !variant.unsupported).length,
  unsupportedReasons: reasons,
  unsupported: projection.unsupported.filter((entry) => !entry.reason.startsWith("router")),
  changedMappings,
  transformation: "model identity, declared dimensions, context/output, capabilities and the recommended flag only; no full source response, pricing or auth data",
};
await writeFile(resolve(destination) + ".provenance.json", JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ ...result, unsupported: result.unsupported.length, changedMappings: changedMappings.length }));
