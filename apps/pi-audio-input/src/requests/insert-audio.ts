import { type ClipLineMatch, findClipLines, notSentLine } from "../clips/line.ts";
import type { AudioClip } from "../clips/store.ts";
import type { AudioApi, JsonObject } from "./audio-api.ts";

/** A clip and the line in the conversation that stands for it. */
interface Placement extends ClipLineMatch {
  clip: AudioClip;
}

function partsOf(item: JsonObject, api: AudioApi): JsonObject[] {
  const key = api.contentKey(item);
  const content = key && item[key];
  if (typeof content === "string") return [api.textPart(content)];
  return Array.isArray(content) ? content : [];
}

function placementsIn(part: JsonObject, findClip: (id: string) => AudioClip | undefined): Placement[] {
  if (typeof part.text !== "string") return [];
  return findClipLines(part.text).flatMap((line) => {
    const clip = findClip(line.id);
    return clip ? [{ ...line, clip }] : [];
  });
}

/** The placements whose clips fit in the request, chosen newest first. */
function selectFitting(placements: readonly Placement[], maxClipChars: number, roomChars: number): Set<Placement> {
  const fitting = new Set<Placement>();
  let room = roomChars;
  for (const placement of placements.toReversed()) {
    const size = placement.clip.data.length;
    if (size > Math.min(room, maxClipChars)) continue;
    room -= size;
    fitting.add(placement);
  }
  return fitting;
}

/** `part` followed by its clips. The lines of clips that do not fit say that they were not sent. */
function expandPart(
  part: JsonObject,
  placements: readonly Placement[],
  fitting: Set<Placement>,
  api: AudioApi,
): JsonObject[] {
  let text = part.text as string;
  for (const placement of placements.toReversed()) {
    if (fitting.has(placement)) continue;
    const { start, end } = placement;
    text = text.slice(0, start) + notSentLine(text.slice(start, end)) + text.slice(end);
  }
  const sent = placements.filter((placement) => fitting.has(placement));
  return [{ ...part, text }, ...sent.map((placement) => api.audioPart(placement.clip))];
}

/** `request` with the clips its conversation refers to, or undefined when it refers to none. */
export function insertAudio(
  request: JsonObject,
  api: AudioApi,
  findClip: (id: string) => AudioClip | undefined,
): JsonObject | undefined {
  const items = request[api.itemsKey];
  if (!Array.isArray(items)) return undefined;

  const contents = items.map((item: JsonObject) =>
    partsOf(item, api).map((part) => ({ part, placements: placementsIn(part, findClip) })),
  );
  const allPlacements = contents.flat().flatMap((content) => content.placements);
  if (allPlacements.length === 0) return undefined;

  const fitting = selectFitting(allPlacements, api.maxClipChars, api.audioRoomChars(request));
  const expanded = items.map((item: JsonObject, index) => {
    const parts = contents[index];
    const key = api.contentKey(item);
    if (!key || parts.every((content) => content.placements.length === 0)) return item;
    return {
      ...item,
      [key]: parts.flatMap(({ part, placements }) =>
        placements.length > 0 ? expandPart(part, placements, fitting, api) : [part],
      ),
    };
  });
  return { ...request, [api.itemsKey]: expanded };
}
