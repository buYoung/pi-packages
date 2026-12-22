import { createHash } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AudioFormat } from "./format.ts";

export interface AudioClip {
  id: string;
  format: AudioFormat;
  /** Base64, as sent to the provider and stored in the session. */
  data: string;
}

const ENTRY_TYPE = "pi-audio-input.clip";

function clipOf(entry: SessionEntry): AudioClip | undefined {
  return entry.type === "custom" && entry.customType === ENTRY_TYPE ? (entry.data as AudioClip) : undefined;
}

export type ClipStore = ReturnType<typeof createClipStore>;

/** The clips of one session. They live in its file, so they survive resuming and forking. */
export function createClipStore(appendEntry: (customType: string, data: AudioClip) => void) {
  const clips = new Map<string, AudioClip>();

  return {
    get: (id: string): AudioClip | undefined => clips.get(id),

    restore(entries: readonly SessionEntry[]): void {
      clips.clear();
      for (const entry of entries) {
        const clip = clipOf(entry);
        if (clip) clips.set(clip.id, clip);
      }
    },

    /** Stores the clip unless `branch`, the current one, already has it. A fork keeps only its own branch. */
    add(format: AudioFormat, bytes: Buffer, branch: readonly SessionEntry[]): AudioClip {
      const id = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const stored = branch.map(clipOf).find((clip) => clip?.id === id);
      if (stored) return stored;
      const clip: AudioClip = { id, format, data: bytes.toString("base64") };
      clips.set(id, clip);
      appendEntry(ENTRY_TYPE, clip);
      return clip;
    },
  };
}
