import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { attachFileArguments, attachToolResult } from "./attachments.ts";
import { createClipStore } from "./clips.ts";
import { insertAudio, maxClipBytes } from "./requests.ts";

/** Without it, models look for a transcription program instead of opening an audio file. */
const READ_GUIDELINE =
  "You can hear audio: to listen to a WAV, MP3, M4A, OGG, or WebM audio file, open it with read, which attaches the sound itself.";

export default function piAudioInput(pi: ExtensionAPI): void {
  const clips = createClipStore(pi);

  pi.on("session_start", (_event, ctx) => clips.restore(ctx.sessionManager.getEntries()));
  pi.on("input", async (event, ctx) => {
    const text = await attachFileArguments(event.text, clips, ctx);
    return text === undefined ? undefined : { action: "transform", text };
  });
  pi.on("before_agent_start", ({ systemPromptOptions: options }, ctx) => {
    if (!maxClipBytes(ctx.model)) return;
    options.toolGuidelines.read = [...(options.toolGuidelines.read ?? []), READ_GUIDELINE];
  });
  pi.on("tool_result", (event, ctx) => attachToolResult(event, clips, ctx));
  pi.on("before_provider_request", (event, ctx) => insertAudio(event.payload, ctx.model, clips));
}
