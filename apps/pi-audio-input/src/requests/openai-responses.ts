import type { AudioFormat } from "../clips/format.ts";
import type { AudioApi } from "./audio-api.ts";

const MIB = 1024 * 1024;

const MIME_TYPES: Record<AudioFormat, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

/** https://developers.openai.com/api/docs/guides/audio-understanding#formats-and-limits */
export const openaiResponses: AudioApi = {
  // 50 MiB for the whole data URL; its prefix is shorter than 64 characters.
  maxClipChars: 50 * MIB - 64,
  // 64 MiB of decoded audio. Compressed files decode to more than their size, which only the provider can tell.
  audioRoomChars: () => Math.floor((64 * MIB) / 3) * 4,
  itemsKey: "input",
  contentKey(item) {
    if (item.role === "user") return "content";
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") return "output";
    return undefined;
  },
  textPart: (text) => ({ type: "input_text", text }),
  audioPart: (clip) => ({
    type: "input_audio",
    audio_url: `data:${MIME_TYPES[clip.format]};base64,${clip.data}`,
  }),
};
