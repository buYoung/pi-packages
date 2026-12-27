import type {
    AgentToolResult,
    ExtensionAPI,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const budgetMs = 24 * 60 * 60 * 1000;
const renewWhenRemainingMs = budgetMs / 2;
const maxSleepSeconds = 12 * 60 * 60;
const inputCheckIntervalMs = 1000;
const clockName = "codex_clock";
const sleepName = "codex_sleep";
export const timeToolNames: readonly string[] = [clockName, sleepName];

export class WorkClock {
    #deadlineMs: number | undefined;
    readonly #interruptions = new Set<() => void>();

    start(): void {
        this.interrupt();
        this.#deadlineMs = Date.now() + budgetMs;
    }

    // Only a provider request can renew the budget. Tool reads never move the deadline.
    deadline(nowMs = Date.now()): string {
        if (
            this.#deadlineMs === undefined ||
            this.#deadlineMs - nowMs <= renewWhenRemainingMs
        ) {
            this.#deadlineMs = nowMs + budgetMs;
        }
        return new Date(this.#deadlineMs).toISOString();
    }

    read(): { now: string; deadline: string } {
        if (this.#deadlineMs === undefined)
            throw new Error("No active Codex task.");
        return {
            now: new Date(Date.now()).toISOString(),
            deadline: new Date(this.#deadlineMs).toISOString(),
        };
    }

    stop(): void {
        this.interrupt();
        this.#deadlineMs = undefined;
    }

    interrupt(): void {
        for (const cancel of this.#interruptions) cancel();
    }

    sleep(
        seconds: unknown,
        signal: AbortSignal | undefined,
        hasPendingMessages: () => boolean,
    ): Promise<void> {
        signal?.throwIfAborted();
        if (hasPendingMessages())
            throw new Error("Sleep interrupted by pending input.");
        if (
            typeof seconds !== "number" ||
            !Number.isInteger(seconds) ||
            seconds < 1 ||
            seconds > maxSleepSeconds
        ) {
            throw new Error(
                `Sleep requires a whole number of seconds from 1 to ${maxSleepSeconds}.`,
            );
        }
        const durationMs = seconds * 1000;
        if (
            this.#deadlineMs === undefined ||
            durationMs > this.#deadlineMs - Date.now()
        ) {
            throw new Error("Sleep would exceed the task deadline.");
        }

        return new Promise<void>((resolve, reject) => {
            const cancel = () => finish(new Error("Sleep interrupted."));
            const timer = setTimeout(() => {
                if (hasPendingMessages()) cancel();
                else finish();
            }, durationMs);
            // Pi can emit input before sleep starts but queue the message after the first check.
            const inputCheck = setInterval(() => {
                if (hasPendingMessages()) cancel();
            }, inputCheckIntervalMs);
            const finish = (error?: Error) => {
                clearTimeout(timer);
                clearInterval(inputCheck);
                signal?.removeEventListener("abort", cancel);
                this.#interruptions.delete(cancel);
                if (error) reject(error);
                else resolve();
            };
            this.#interruptions.add(cancel);
            signal?.addEventListener("abort", cancel, { once: true });
        });
    }
}

export function registerTimeTools(
    pi: ExtensionAPI,
    clock: WorkClock,
    active: () => boolean,
): void {
    function requireActive(): void {
        if (!active())
            throw new Error(
                "Persistent mode is not active for this Codex task.",
            );
    }

    function timeResult(): AgentToolResult {
        const details = clock.read();
        return {
            content: [{ type: "text", text: JSON.stringify(details) }],
            details,
        };
    }

    pi.registerTool({
        name: clockName,
        label: "Codex clock",
        description:
            "Read the current UTC time and task deadline without extending it.",
        defaultActive: false,
        exposure: "model-only",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            openWorldHint: false,
        },
        parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
        } as ToolDefinition["parameters"],
        async execute(_id, _params, signal) {
            signal?.throwIfAborted();
            requireActive();
            return timeResult();
        },
    });

    pi.registerTool({
        name: sleepName,
        label: "Codex sleep",
        description:
            "Wait up to 12 hours within the task deadline. New input interrupts the wait.",
        defaultActive: false,
        exposure: "model-only",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            openWorldHint: false,
        },
        parameters: {
            type: "object",
            properties: {
                seconds: {
                    type: "integer",
                    minimum: 1,
                    maximum: maxSleepSeconds,
                },
            },
            required: ["seconds"],
            additionalProperties: false,
        } as ToolDefinition["parameters"],
        async execute(_id, params, signal, _onUpdate, ctx) {
            requireActive();
            const seconds = (params as { seconds?: unknown })?.seconds;
            await clock.sleep(seconds, signal, () => ctx.hasPendingMessages());
            return timeResult();
        },
    });
}
