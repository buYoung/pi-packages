import {
    type ExtensionAPI,
    getAgentDir,
    VERSION,
} from "@earendil-works/pi-coding-agent";
import { registerMemoryCommands } from "./pi/command-registration.js";
import { RuntimeHost } from "./pi/runtime-host.js";
import { registerSessionEvents } from "./pi/session-events.js";
import { registerMemoryTools } from "./pi/tools.js";

export interface CodexMemoryOptions {
    /** Optional SDK-owned storage directory. Provider authentication remains host-owned. */
    agentDir?: string;
}

export default function codexMemory(
    pi: ExtensionAPI,
    options: CodexMemoryOptions = {},
): void {
    const [major, minor] = VERSION.split(".").map(Number);
    if (!Number.isFinite(major) || major! < 1 || (major === 1 && minor! < 4))
        throw new Error("pi-codex-memory requires Pi 1.4.0 or later.");
    const host = new RuntimeHost(pi, () => options.agentDir ?? getAgentDir());
    registerSessionEvents(pi, host);
    registerMemoryCommands(pi, host);
    registerMemoryTools(pi, host);
}
