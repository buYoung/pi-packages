import type {
    SessionEntry,
    SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS } from "../config.js";
import { digest } from "../safety.js";
import {
    COMPACTION_BOUNDARY,
    itemBytes,
    type RenderItem,
    SEPARATOR_BYTES,
} from "./rendering.js";

/**
 * Rendered bytes packed into one conversation part. Fixed rather than taken from settings, so part
 * boundaries, and the memories keyed by them, stay put when the input budget changes.
 */
const PART_BYTES = DEFAULT_SETTINGS.maxInputBytes - 8192;
/** A contiguous range of projection entries rendered as one extraction input. */
interface ConversationPart {
    /** The boundary entry the part starts at; null for the start of the branch. */
    start: SessionEntry | null;
    /** The boundary entry that starts the next part; null for the latest part. */
    end: SessionEntry | null;
    /** Projection entry indexes [from, to). */
    from: number;
    to: number;
    items: RenderItem[];
    sizeBytes: number;
}
function entryKey(entry: SessionEntry | null): string {
    return entry ? `${entry.id}@${entry.timestamp}` : "root";
}
/**
 * Splits the projection at compaction boundaries and at `attachmentId`, then packs consecutive
 * pieces into parts of at most PART_BYTES, so a conversation within that budget stays one part.
 * Packing runs from the start, so earlier parts keep their boundaries as the conversation grows.
 * A binding attached mid-conversation always starts a new part.
 */
export function conversationParts(
    projection: SessionProjection,
    items: readonly RenderItem[],
    attachmentId: string | undefined,
): ConversationPart[] {
    const pieces: (ConversationPart & { isHard: boolean })[] = [];
    let itemIndex = 0;
    projection.entries.forEach(({ sourceEntry }, index) => {
        const isHard = sourceEntry.id === attachmentId;
        const isBoundary =
            isHard ||
            sourceEntry.type === "compaction" ||
            (sourceEntry.type === "custom" &&
                sourceEntry.customType === COMPACTION_BOUNDARY);
        if (!pieces.length || (isBoundary && index > 0))
            pieces.push({
                start: pieces.length ? sourceEntry : null,
                end: null,
                from: index,
                to: index,
                items: [],
                sizeBytes: 0,
                isHard,
            });
        const piece = pieces.at(-1)!;
        piece.to = index + 1;
        while (items[itemIndex]?.entryIndex === index)
            piece.items.push(items[itemIndex++]!);
    });
    const parts: ConversationPart[] = [];
    for (const piece of pieces) {
        piece.sizeBytes = itemBytes(piece.items);
        const last = parts.at(-1);
        const joinedBytes = last
            ? last.sizeBytes +
              piece.sizeBytes +
              (last.items.length && piece.items.length ? SEPARATOR_BYTES : 0)
            : 0;
        if (
            last &&
            !piece.isHard &&
            (!last.items.length || joinedBytes <= PART_BYTES)
        ) {
            for (const item of piece.items) last.items.push(item);
            last.sizeBytes = joinedBytes;
            last.to = piece.to;
        } else
            parts.push({
                start: piece.start,
                end: null,
                from: piece.from,
                to: piece.to,
                items: piece.items,
                sizeBytes: piece.sizeBytes,
            });
    }
    for (let index = 0; index + 1 < parts.length; index++)
        parts[index]!.end = parts[index + 1]!.start;
    // A part with nothing to render, such as history before an attached binding that has none, is not counted.
    return parts.filter((part) => part.items.length);
}
/**
 * The latest part of a session is keyed by the session, and by the session ID alone when it is
 * the only part, as before sessions had parts. A closed part is keyed by the entries that bound
 * it, so a fork that copied it shares its memory.
 */
export function partId(
    sessionId: string,
    root: SessionEntry,
    part: ConversationPart,
): string {
    if (!part.end)
        return part.start
            ? `part-${digest(JSON.stringify([sessionId, entryKey(part.start)])).slice(0, 32)}`
            : sessionId;
    return `part-${digest(JSON.stringify([entryKey(root), entryKey(part.start), entryKey(part.end)])).slice(0, 32)}`;
}
