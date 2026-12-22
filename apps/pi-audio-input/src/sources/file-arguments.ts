import { type AttachTarget, attachAudioFile } from "./attach.ts";

/** What Pi makes of an `@file` command-line argument: the whole file decoded as text. */
const FILE_ARGUMENT = /<file name="([^"\n]+)">\n[\s\S]*?\n<\/file>/g;

/** `text` with the audio files given as `@file` arguments attached, or undefined when it has none. */
export async function attachFileArguments(text: string, target: AttachTarget): Promise<string | undefined> {
  let attached = "";
  let end = 0;
  for (const block of text.matchAll(FILE_ARGUMENT)) {
    const line = await attachAudioFile(block[1], target);
    if (!line) continue;
    attached += text.slice(end, block.index) + line;
    end = block.index + block[0].length;
  }
  return end > 0 ? attached + text.slice(end) : undefined;
}
