import { createHash } from "node:crypto";
import { type ExtensionAPI, formatSize, type SessionEntry } from "@earendil-works/pi-coding-agent";

/** Formats that both GPT-6.3 Astra and Gemini accept. */
export type AudioFormat = "wav" | "mp3" | "m4a" | "ogg" | "webm";

export interface AudioClip {
  id: string;
  format: AudioFormat;
  /** Base64, as sent to the provider and stored in the session. */
  data: string;
}

const ENTRY_TYPE = "pi-audio-input.clip";

/**
 * A line that stands for a clip in the conversation. Pi messages hold only text and images, so the audio itself stays
 * in a session entry and joins the request where this line is.
 */
export const CLIP_LINE = /^\[Audio #([0-9a-f]{16}) .*\]$/gm;

/**
 * The format of `bytes` from its header, or undefined when it is not audio in a supported format. A provider rejects
 * every later request of a conversation that holds a file it cannot decode, so the file name is not enough.
 */
export function detectAudioFormat(bytes: Buffer): AudioFormat | undefined {
  const ascii = (start: number, end: number) => bytes.toString("latin1", start, end);
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  if (ascii(4, 8) === "ftyp") return "m4a";
  if (ascii(0, 4) === "OggS") return "ogg";
  // WebM is usually video; the track list with the codec IDs is at the start.
  if (ascii(0, 4) === "\x1a\x45\xdf\xa3") return /V_(?:VP8|VP9|AV1)/.test(ascii(0, 65536)) ? undefined : "webm";
  // An ID3 tag, or an MPEG frame header of layer III.
  if (ascii(0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2)) return "mp3";
  return undefined;
}

export type ClipStore = ReturnType<typeof createClipStore>;

/** The clips of one session. They live in its file, so they survive resuming and forking. */
export function createClipStore(pi: ExtensionAPI) {
  const clips = new Map<string, AudioClip>();
  const clipOf = (entry: SessionEntry) =>
    entry.type === "custom" && entry.customType === ENTRY_TYPE ? (entry.data as AudioClip) : undefined;

  return {
    get: (id: string): AudioClip | undefined => clips.get(id),

    restore(entries: readonly SessionEntry[]): void {
      clips.clear();
      for (const entry of entries) {
        const clip = clipOf(entry);
        if (clip) clips.set(clip.id, clip);
      }
    },

    /** Stores the clip on the current branch, given as `branch`, and returns its line. */
    add(name: string, format: AudioFormat, bytes: Buffer, branch: readonly SessionEntry[]): string {
      const id = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      if (!branch.some((entry) => clipOf(entry)?.id === id)) {
        const clip: AudioClip = { id, format, data: bytes.toString("base64") };
        clips.set(id, clip);
        pi.appendEntry(ENTRY_TYPE, clip);
      }
      return `[Audio #${id} ${name.replace(/\s+/g, " ")} (${format}, ${formatSize(bytes.length)})]`;
    },
  };
}
