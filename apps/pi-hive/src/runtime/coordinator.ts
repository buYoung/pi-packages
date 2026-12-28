import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { asksUser, delegates } from "./delegation.ts";

// Filter only the coordinator's outgoing tool declarations, including replayed ones. Leave the prompt text
// alone: Claude Bridge refuses a prompt that differs from the one Pi assembled for the turn.
export function restrictCoordinator(pi: ExtensionAPI, active: () => boolean) {
  pi.on("context_with_system", ({ messages }) => {
    if (!active()) return;
    const hidden = new Set<string>();
    for (const tool of pi.getAllTools()) {
      if (asksUser(tool.name, tool) || delegates(tool.name, tool)) hidden.add(tool.name);
    }
    const visible = ({ name }: { name: string }) => !hidden.has(name) && !asksUser(name) && !delegates(name);
    return {
      messages: messages.map((message) => {
        if (message.role !== "system") return message;
        const next = { ...message };
        if (next.toolsAdded) next.toolsAdded = next.toolsAdded.filter(visible);
        if (next.toolsRemoved) next.toolsRemoved = next.toolsRemoved.filter(visible);
        return next;
      }),
    };
  });
}
