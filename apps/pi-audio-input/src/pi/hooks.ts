import { type ExtensionAPI, type ExtensionContext, isReadToolResult } from "@earendil-works/pi-coding-agent";
import { AUDIO_FORMATS } from "../clips/format.ts";
import type { ClipStore } from "../clips/store.ts";
import { audioApiFor } from "../models.ts";
import { type JsonObject, maxClipBytes } from "../requests/audio-api.ts";
import { insertAudio } from "../requests/insert-audio.ts";
import type { AttachTarget } from "../sources/attach.ts";
import { attachFileArguments } from "../sources/file-arguments.ts";
import { attachMcpResult } from "../sources/mcp-result.ts";
import { attachReadResult } from "../sources/read-result.ts";

/** Without it, models look for a transcription program instead of opening an audio file. */
const READ_GUIDELINE = `You can hear audio: to listen to an audio file (${AUDIO_FORMATS.join(", ")}), open it with read, which attaches the sound itself.`;

/** Connects the sources and requests to Pi. With a model that does not take audio, every hook leaves Pi as it is. */
export function registerAudioHooks(pi: ExtensionAPI, clips: ClipStore): void {
  function targetFor(ctx: ExtensionContext): AttachTarget | undefined {
    const api = audioApiFor(ctx.model);
    return (
      api && {
        maxBytes: maxClipBytes(api),
        addClip: (format, bytes) => clips.add(format, bytes, ctx.sessionManager.getBranch()),
      }
    );
  }

  pi.on("session_start", (_event, ctx) => clips.restore(ctx.sessionManager.getEntries()));

  pi.on("before_agent_start", ({ systemPromptOptions: options }, ctx) => {
    if (!audioApiFor(ctx.model)) return;
    options.toolGuidelines.read = [...(options.toolGuidelines.read ?? []), READ_GUIDELINE];
  });

  pi.on("input", async (event, ctx) => {
    const target = targetFor(ctx);
    const text = target && (await attachFileArguments(event.text, target));
    return text === undefined ? undefined : { action: "transform", text };
  });

  pi.on("tool_result", (event, ctx) => {
    const target = targetFor(ctx);
    // The result of a nested call goes to the script that made it, not to the model.
    if (!target || event.parentToolCallId) return undefined;
    return isReadToolResult(event) ? attachReadResult(event, ctx.cwd, target) : attachMcpResult(event, target);
  });

  pi.on("before_provider_request", (event, ctx) => {
    const request = event.payload as JsonObject;
    const api = audioApiFor(ctx.model);
    // A request can be for another model than the conversation's.
    return api && request.model === ctx.model?.id ? insertAudio(request, api, clips.get) : undefined;
  });
}
