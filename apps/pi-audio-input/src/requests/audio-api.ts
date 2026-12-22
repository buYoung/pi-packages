import type { AudioClip } from "../clips/store.ts";

export type JsonObject = Record<string, unknown>;

/** How requests of one provider API carry audio. Sizes count base64 characters. */
export interface AudioApi {
  maxClipChars: number;
  /** Room for audio in `request`, which has none yet. */
  audioRoomChars(request: JsonObject): number;
  /** The request field that lists the conversation. */
  itemsKey: string;
  /** The field of a conversation item that can hold audio, if any. It holds a string or a list of parts. */
  contentKey(item: JsonObject): string | undefined;
  textPart(text: string): JsonObject;
  audioPart(clip: AudioClip): JsonObject;
}

export function maxClipBytes(api: AudioApi): number {
  return Math.floor(api.maxClipChars / 4) * 3;
}
