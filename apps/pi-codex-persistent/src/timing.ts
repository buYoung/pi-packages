export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

type TimingItem =
    | {
          type: "reasoning_deadline";
          id: string;
          deadline: string;
          reason?: string;
      }
    | { type: "current_time_reminder"; id: string; current_time: string }
    | { type: "clock_call"; id: string; call_id: string }
    | {
          type: "clock_call_output";
          id: string;
          call_id: string;
          output: string;
      };
type Anchor = { id: string | undefined; callId: string | undefined };
type Output = TimingItem | Anchor;

// Keep only the hosted clock's fields and identifiers for items that Pi
// already replays. Never retain messages, reasoning, arguments, or results.
function project(item: unknown): Output | undefined {
    if (!isRecord(item)) return;
    const { type, id, call_id, deadline, reason, current_time, output } = item;
    const callId = typeof call_id === "string" ? call_id : undefined;
    if (typeof id === "string") {
        if (type === "reasoning_deadline" && typeof deadline === "string") {
            const timing: TimingItem = { type, id, deadline };
            if (typeof reason === "string") timing.reason = reason;
            return timing;
        }
        if (
            type === "current_time_reminder" &&
            typeof current_time === "string"
        )
            return { type, id, current_time };
        if (type === "clock_call" && callId)
            return { type, id, call_id: callId };
        if (
            type === "clock_call_output" &&
            callId &&
            typeof output === "string"
        )
            return { type, id, call_id: callId, output };
        return { id, callId };
    }
    if (callId) return { id: undefined, callId };
}

interface Frame {
    offset: number;
    output: Output[];
}

export class TimingHistory {
    private readonly frames: Frame[] = [];
    private readonly pending = new Map<number, Output>();
    private offset: number | undefined;

    observe(data: unknown): void {
        if (this.offset === undefined || !isRecord(data)) return;
        switch (data.type) {
            case "response.created":
                this.pending.clear();
                return;
            case "response.output_item.done": {
                const item = project(data.item);
                if (item && typeof data.output_index === "number")
                    this.pending.set(data.output_index, item);
                return;
            }
            case "response.completed": {
                const response = data.response;
                if (
                    isRecord(response) &&
                    (response.status === undefined ||
                        response.status === "completed")
                ) {
                    // The final output is authoritative. Some streams only supplied
                    // the items separately; never commit those before completion.
                    const output =
                        Array.isArray(response.output) && response.output.length
                            ? response.output
                                  .map(project)
                                  .filter((item) => item !== undefined)
                            : [...this.pending]
                                  .sort(([a], [b]) => a - b)
                                  .map(([, item]) => item);
                    if (output.some((item) => "type" in item))
                        this.frames.push({ offset: this.offset, output });
                }
                break;
            }
            case "response.failed":
            case "response.incomplete":
            case "error":
                break;
            default:
                return;
        }
        this.pending.clear();
        this.offset = undefined;
    }

    prepare(
        input: unknown[],
        mode: "stored" | "continuation" | "replay",
    ): unknown[] {
        this.pending.clear();
        this.offset = mode === "stored" ? undefined : input.length;
        if (mode !== "replay" || !this.frames.length) return input;

        const ids = new Map<string, number>();
        const calls = new Map<string, number>();
        let cutoffIndex = input.length;
        for (const [index, item] of input.entries()) {
            if (!isRecord(item)) continue;
            if (item.role === "user") cutoffIndex = index + 1;
            if (typeof item.id === "string") ids.set(item.id, index);
            if (typeof item.call_id === "string" && !calls.has(item.call_id))
                calls.set(item.call_id, index);
        }

        // Rebuild the gaps between Pi's native output items. IDs survive
        // changes in the prompt length and call IDs survive tool ID rewrites.
        const gaps = new Map<number, TimingItem[]>();
        const seen = new Set<string>();
        function insert(index: number, items: TimingItem[]): void {
            if (!items.length) return;
            const gap = gaps.get(index) ?? [];
            gap.push(...items);
            gaps.set(index, gap);
        }

        let compactedDeadline: TimingItem | undefined;
        for (const frame of this.frames) {
            let missing: TimingItem[] = [];
            let after: number | undefined;
            let hasAnchor = false;
            for (const item of frame.output) {
                let index =
                    item.id === undefined ? undefined : ids.get(item.id);
                if ("type" in item) {
                    if (seen.has(item.id)) continue;
                    seen.add(item.id);
                    if (index === undefined) missing.push(item);
                } else {
                    hasAnchor = true;
                    if (index === undefined && item.callId)
                        index = calls.get(item.callId);
                }
                if (index === undefined) continue;
                // A steering message can come after the retained replies. The
                // cutoff from their compacted prefix must still precede them.
                cutoffIndex = Math.min(cutoffIndex, index);
                insert(index, missing);
                missing = [];
                const anchor = input[index];
                const isResult =
                    isRecord(anchor) &&
                    (anchor.type === "function_call_output" ||
                        anchor.type === "custom_tool_call_output");
                after = isResult ? index : index + 1;
            }
            if (after !== undefined) {
                insert(after, missing);
            } else if (!hasAnchor && frame.offset <= input.length) {
                cutoffIndex = Math.min(cutoffIndex, frame.offset);
                insert(frame.offset, missing);
            } else {
                // Compaction removed this reply. Retain the cutoff, not the
                // obsolete reminders and calls from the discarded transcript.
                for (const item of missing)
                    if (item.type === "reasoning_deadline")
                        compactedDeadline = item;
            }
        }
        const result: unknown[] = [];
        for (let index = 0; index <= input.length; index++) {
            if (index === cutoffIndex && compactedDeadline)
                result.push({ ...compactedDeadline });
            const gap = gaps.get(index);
            if (gap) {
                for (const item of gap) result.push({ ...item });
            }
            if (index < input.length) result.push(input[index]);
        }
        return result;
    }
}
