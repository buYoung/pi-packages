import type { AudioFormat } from "../clips/format.ts";
import type { AudioApi } from "./audio-api.ts";

const MAX_REQUEST_BYTES = 20_000_000;

const MIME_TYPES: Record<AudioFormat, string> = {
  wav: "audio/wav",
  mp3: "audio/mp3",
  m4a: "audio/m4a",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

/** https://ai.google.dev/gemini-api/docs/audio */
export const googleInteractions: AudioApi = {
  maxClipChars: MAX_REQUEST_BYTES,
  audioRoomChars: (request) => MAX_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(request)),
  itemsKey: "input",
  contentKey(item) {
    if (item.type === "user_input") return "content";
    if (item.type === "function_result") return "result";
    return undefined;
  },
  textPart: (text) => ({ type: "text", text }),
  audioPart: (clip) => ({ type: "audio", mime_type: MIME_TYPES[clip.format], data: clip.data }),
};
