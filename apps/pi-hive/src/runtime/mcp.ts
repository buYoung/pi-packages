import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { delegates } from "./delegation.ts";

export function isMcp(name: string) {
  return name.startsWith("mcp__");
}

export function readOnlyMcp({ name, annotations, exposure, reachesTools }: ToolInfo) {
  return (
    isMcp(name) &&
    !delegates(name) &&
    exposure !== "hidden" &&
    exposure !== "model-only" &&
    !reachesTools &&
    annotations?.readOnlyHint === true &&
    annotations.destructiveHint !== true
  );
}
