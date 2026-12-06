import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { safeError } from "../safety.js";
import { type CommandOptions, memoryCommand } from "./commands.js";
import type { RuntimeHost } from "./runtime-host.js";
import { settingsCommand } from "./settings-commands.js";

/**
 * Registers /codex-memory and /codex-memory-settings. One memory menu is open at a time; while it
 * is, the scheduler pauses without cancelling a running job.
 */
export function registerMemoryCommands(
    pi: ExtensionAPI,
    host: RuntimeHost,
): void {
    let isManaging = false;
    const pages: [
        name: string,
        description: string,
        open: (options: CommandOptions) => Promise<void>,
    ][] = [
        [
            "codex-memory",
            "Turn memory on or off, choose its models and scope, and review saved memories",
            (options) =>
                memoryCommand({
                    ...options,
                    changeScope: (mode) =>
                        host.changeScope(options.runtime, options.ctx, mode),
                }),
        ],
        [
            "codex-memory-settings",
            "Memory jobs, timing, limits and other repositories",
            settingsCommand,
        ],
    ];
    for (const [name, description, open] of pages)
        pi.registerCommand(name, {
            description,
            handler: async (args, ctx) => {
                if (args.trim())
                    ctx.ui.notify(
                        `/${name} takes no arguments; it opens its page.`,
                        "warning",
                    );
                if (ctx.hasUI && isManaging) {
                    ctx.ui.notify("A memory menu is already open.", "warning");
                    return;
                }
                const ownsManagement = ctx.hasUI;
                if (ownsManagement) isManaging = true;
                try {
                    const memory = await host.get(ctx);
                    if (ownsManagement) {
                        // Pauses the scheduler without cancelling a running job.
                        memory.setManaging(true);
                        await ctx.waitForIdle();
                    }
                    await open({
                        ctx,
                        runtime: memory,
                        repositories: {
                            store: memory.store,
                            scope: memory.scope,
                            cwd: memory.cwd,
                            signal: memory.signal,
                        },
                        show: (text) =>
                            pi.sendMessage({
                                customType: "pi-codex-memory.status",
                                content: text,
                                display: true,
                            }),
                    });
                } catch (error) {
                    pi.sendMessage({
                        customType: "pi-codex-memory.error",
                        content: safeError(error),
                        display: true,
                    });
                } finally {
                    if (ownsManagement) {
                        isManaging = false;
                        host.current?.setManaging(false);
                    }
                }
            },
        });
}
