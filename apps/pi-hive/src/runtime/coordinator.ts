import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { asksUser, delegates } from "./delegation.ts";

// A board notification runs on the parent session. Filter the outgoing copy,
// including replayed declarations, without changing normal parent turns.
export function restrictCoordinator(pi: ExtensionAPI, active: () => boolean) {
  pi.on("context_with_system", ({ messages }) => {
    if (!active()) return;
    const hidden = new Set<string>();
    const guidelines = new Set<string>();
    for (const tool of pi.getAllTools()) {
      if (!asksUser(tool.name, tool) && !delegates(tool.name, tool)) continue;
      hidden.add(tool.name);
      for (const rule of tool.promptGuidelines ?? []) guidelines.add(`- ${rule}`);
    }
    const visible = ({ name }: { name: string }) => !hidden.has(name) && !asksUser(name) && !delegates(name);
    return {
      messages: messages.map((message) => {
        if (message.role !== "system") return message;
        const next = { ...message };
        if (next.toolsAdded) next.toolsAdded = next.toolsAdded.filter(visible);
        if (next.toolsRemoved) next.toolsRemoved = next.toolsRemoved.filter(visible);
        if (next.sections) {
          next.sections = { ...next.sections };
          for (const key of ["tools", "rules"]) {
            const section = next.sections[key];
            if (section)
              next.sections[key] = section
                .split("\n")
                .filter((line) => !guidelines.has(line) && !hidden.has(/^- ([\w-]+):/.exec(line)?.[1] ?? ""))
                .join("\n");
          }
        }
        return next;
      }),
    };
  });
}
