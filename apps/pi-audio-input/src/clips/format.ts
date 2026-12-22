/** Formats that every supported model accepts. */
export const AUDIO_FORMATS = ["wav", "mp3", "m4a", "ogg", "webm"] as const;
export type AudioFormat = (typeof AUDIO_FORMATS)[number];

const AUDIO_FILE_NAME = new RegExp(`\\.(?:${AUDIO_FORMATS.join("|")})$`, "i");

export function hasAudioFileName(path: string): boolean {
  return AUDIO_FILE_NAME.test(path);
}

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
