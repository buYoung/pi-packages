import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AudioClip, type AudioFormat, CLIP_LINE, type ClipStore } from "./clips.ts";

type JsonObject = Record<string, unknown>;

/** How one provider API takes audio. Sizes count base64 characters. */
interface AudioApi {
  textType: string;
  maxClipSize: number;
  /** Room for audio in a request that has `payload` as its content so far. */
  audioRoom(payload: JsonObject): number;
  /** The field of a request item that can hold audio. */
  contentField(item: JsonObject): string | undefined;
  toPart(clip: AudioClip): JsonObject;
}

const MIB = 1024 * 1024;

const RESPONSES_MIME_TYPES: Record<AudioFormat, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

/** https://developers.openai.com/api/docs/guides/audio-understanding#formats-and-limits */
const responsesApi: AudioApi = {
  textType: "input_text",
  // 50 MiB for the whole data URL; its prefix is shorter than 64 characters.
  maxClipSize: 50 * MIB - 64,
  // 64 MiB of decoded audio. Compressed files decode to more than their size, which only the provider can tell.
  audioRoom: () => Math.floor((64 * MIB) / 3) * 4,
  contentField(item) {
    if (item.role === "user") return "content";
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") return "output";
    return undefined;
  },
  toPart: (clip) => ({
    type: "input_audio",
    audio_url: `data:${RESPONSES_MIME_TYPES[clip.format]};base64,${clip.data}`,
  }),
};

const GOOGLE_REQUEST_SIZE = 20_000_000;

/** https://ai.google.dev/gemini-api/docs/audio */
const interactionsApi: AudioApi = {
  textType: "text",
  maxClipSize: GOOGLE_REQUEST_SIZE,
  audioRoom: (payload) => GOOGLE_REQUEST_SIZE - Buffer.byteLength(JSON.stringify(payload)),
  contentField(item) {
    if (item.type === "user_input") return "content";
    if (item.type === "function_result") return "result";
    return undefined;
  },
  toPart: (clip) => ({ type: "audio", mime_type: `audio/${clip.format}`, data: clip.data }),
};

const AUDIO_MODELS: Record<string, { api: AudioApi; ids: readonly string[] }> = {
  "openai-codex": { api: responsesApi, ids: ["gpt-6.3-astra"] },
  "google-ai-ultra": {
    api: interactionsApi,
    ids: ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-helium", "gemini-3.5-flash-lite"],
  },
};

function audioApiOf(model: ExtensionContext["model"]): AudioApi | undefined {
  const supported = model && AUDIO_MODELS[model.provider];
  return supported?.ids.includes(model!.id) ? supported.api : undefined;
}

/** The largest file `model` takes, in bytes, or undefined when it does not take audio. */
export function maxClipBytes(model: ExtensionContext["model"]): number | undefined {
  const api = audioApiOf(model);
  return api && Math.floor(api.maxClipSize / 4) * 3;
}

/**
 * `payload` with each clip after the text that holds its line, or undefined when there is nothing to add. Clips are
 * added newest first; the line of a clip that no longer fits in the request says that it was not sent.
 */
export function insertAudio(
  payload: unknown,
  model: ExtensionContext["model"],
  clips: ClipStore,
): JsonObject | undefined {
  const api = audioApiOf(model);
  const request = payload as JsonObject;
  if (!api || request.model !== model!.id || !Array.isArray(request.input)) return undefined;

  let room: number | undefined;
  const expandText = (part: JsonObject): JsonObject[] => {
    if (part.type !== api.textType || typeof part.text !== "string") return [part];
    let text = part.text;
    const audio: JsonObject[] = [];
    for (const line of [...text.matchAll(CLIP_LINE)].reverse()) {
      const clip = clips.get(line[1]);
      if (!clip) continue;
      room ??= api.audioRoom(request);
      if (clip.data.length > Math.min(room, api.maxClipSize)) {
        const end = line.index + line[0].length;
        text = `${text.slice(0, end - 1)}, not sent: the request is too large]${text.slice(end)}`;
        continue;
      }
      room -= clip.data.length;
      audio.unshift(api.toPart(clip));
    }
    return [{ ...part, text }, ...audio];
  };

  const input: JsonObject[] = request.input.toReversed().map((item: JsonObject) => {
    const field = api.contentField(item);
    const content = field && item[field];
    const parts = typeof content === "string" ? [{ type: api.textType, text: content }] : content;
    if (!field || !Array.isArray(parts)) return item;
    const hasClip = parts.some((part) => typeof part.text === "string" && part.text.search(CLIP_LINE) !== -1);
    return hasClip ? { ...item, [field]: parts.toReversed().map(expandText).reverse().flat() } : item;
  });
  return room === undefined ? undefined : { ...request, input: input.reverse() };
}
