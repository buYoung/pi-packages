import {
    budgetInstructions,
    codexInstructions,
    developerMessage,
} from "./prompts.js";
import { isRecord } from "./timing.js";

const reminderIntervalMs = 1000;

function utc(value: string | number): string {
    return `${new Date(value).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

interface TimeUpdate {
    offset: number;
    nowMs: number;
    deadline: string;
}

// Pi rebuilds the transcript before computing the WebSocket delta. Reconstruct
// the original prefix, including the time seen by each earlier response. Keep
// only timing metadata and our own generated text, never user or tool data.
export class CodexContext {
    private readonly updates: TimeUpdate[] = [];
    private readonly injected = new Set<string>();

    wasInjected(text: string): boolean {
        return this.injected.has(text);
    }

    prepare(input: unknown[], start: number, deadline: string, nowMs: number) {
        const length = input.length - start;
        // A retry can replace the reminder at the current boundary, never
        // insert another one beside it. A shorter replay drops later updates.
        let last = this.updates.at(-1);
        while (last && last.offset >= length) {
            this.updates.pop();
            last = this.updates.at(-1);
        }
        if (
            !last ||
            nowMs - last.nowMs >= reminderIntervalMs ||
            last.deadline !== deadline
        ) {
            this.updates.push({ offset: length, nowMs, deadline });
        }

        const result = input.slice(0, start);
        this.injected.clear();
        const append = (text: string) => {
            this.injected.add(text);
            result.push(developerMessage(text));
        };
        const initialDeadline = this.updates[0].deadline;
        append(codexInstructions);
        append(
            `${budgetInstructions}\n\nThe task deadline is ${utc(initialDeadline)}.`,
        );
        let cursor = start;
        let previousDeadline = initialDeadline;
        for (const update of this.updates) {
            const boundary = start + update.offset;
            // A context edit can shift the next response. Never splice a
            // stale reminder into a sequence of calls and tool results.
            if (boundary < input.length && !startsResponse(input[boundary]))
                continue;
            while (cursor < boundary) result.push(input[cursor++]);
            append(
                `<current_time_reminder>It is ${utc(update.nowMs)}.</current_time_reminder>`,
            );
            if (previousDeadline !== update.deadline) {
                append(
                    `<developer_instructions>The task deadline is ${utc(update.deadline)}. This replaces the previous task deadline.</developer_instructions>`,
                );
                previousDeadline = update.deadline;
            }
        }
        while (cursor < input.length) result.push(input[cursor++]);
        return result;
    }
}

function startsResponse(item: unknown): boolean {
    return (
        isRecord(item) &&
        (item.role === "assistant" ||
            item.type === "reasoning" ||
            item.type === "function_call" ||
            item.type === "custom_tool_call")
    );
}
