import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import audioInput from "../src/index.ts";

type Handler = (event: any, ctx: any) => any;

export const ASTRA = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra" };
export const NEON = { provider: "google-ai-ultra", api: "google-interactions", id: "gemini-4-neon" };

/** One session of the extension. `entries` is its session file. */
export function startSession(options: { model: object; cwd?: string; entries?: any[] }) {
  const handlers = new Map<string, Handler>();
  const entries = options.entries ?? [];
  audioInput({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: options.cwd ?? "/",
    model: options.model,
    sessionManager: { getEntries: () => entries, getBranch: () => entries },
  };
  const emit = (name: string, event: object = {}) => handlers.get(name)!({ type: name, ...event }, ctx);
  emit("session_start");

  return {
    ctx,
    entries,
    emit,
    read: (path: string, event: object = {}) =>
      emit("tool_result", {
        toolName: "read",
        input: { path },
        content: [{ type: "text", text: "RIFF" }],
        isError: false,
        ...event,
      }),
    request: (input: object[], model = ctx.model as { id: string }) =>
      emit("before_provider_request", { payload: { model: model.id, input } }),
  };
}
