import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

export type ToolRegistry = Pick<ExtensionAPI, "getAllTools">;

export function isMcp(name: string) {
  return name.startsWith("mcp__");
}

export function readOnlyMcp({ name, annotations, exposure, reachesTools }: ToolInfo) {
  return (
    isMcp(name) &&
    exposure !== "hidden" &&
    exposure !== "model-only" &&
    !reachesTools &&
    annotations?.readOnlyHint === true &&
    annotations.destructiveHint !== true
  );
}
