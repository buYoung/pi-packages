import type { Action } from "./model.ts";
import { schema, string, text } from "./values.ts";

export type Actions = Action[] | (() => Action[]);

// Keep discovery local to this conversation. Calling Pi's own tool_search would
// change the parent model's active set, including tools inaccessible to Hive.
export function loadout(source: Actions) {
  const loaded = new Set<string>();
  return () => {
    const actions = typeof source === "function" ? source() : source;
    const pending = actions.filter((a) => a.deferred && !loaded.has(a.name));
    if (!pending.length) return actions;
    const direct = actions.filter((a) => !a.deferred || loaded.has(a.name));
    direct.push({
      name: "tool_search",
      description: "Find available package tools by name or purpose. Matching tools are available next turn.",
      parameters: schema({ query: text }, ["query"]),
      async run(input) {
        const terms = string(input.query, "query").toLowerCase().split(/\s+/);
        const matches = pending
          .map((tool) => {
            const name = tool.name.toLowerCase();
            const description = tool.description.toLowerCase();
            const score = terms.reduce(
              (n, term) => n + (name === term ? 10 : name.includes(term) ? 3 : description.includes(term) ? 1 : 0),
              0,
            );
            return { tool, score };
          })
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8);
        for (const { tool } of matches) loaded.add(tool.name);
        return matches.map(({ tool }) => tool.name);
      },
    });
    return direct;
  };
}
