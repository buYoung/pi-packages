import type { Message, Tool } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, type SessionManager } from "@earendil-works/pi-coding-agent";

// Keep only the active branch's model-visible context, not the parent's unmasked
// session file, extension records, or an in-flight tool batch.
export function replay(session: SessionManager) {
  const messages = convertToLlm(session.buildSessionContext().messages).filter((m) => m.role !== "system");
  const complete: Message[] = [];
  // A previous interruption remains in the append-only file even after later turns succeed.
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "user") complete.push(message);
    if (message.role !== "assistant") continue;
    const pending = new Set(message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])));
    const batch: Message[] = [message];
    while (messages[i + 1]?.role === "toolResult") {
      const result = messages[++i];
      if (result.role === "toolResult" && pending.delete(result.toolCallId)) batch.push(result);
    }
    if (!pending.size) complete.push(...batch);
  }
  return complete;
}

// Keep the complete session on disk. For inference, drop old turns only at a
// message boundary and never separate a tool call from its results.
export function workerContext(
  messages: Message[],
  task: Message,
  prompt: string,
  tools: Tool[],
  window: number,
  maxOutput: number,
) {
  const reserve = Math.min(maxOutput, Math.ceil(window / 4));
  const overhead = Math.ceil((prompt.length + JSON.stringify(tools).length) / 4) + 128;
  let remaining = window - reserve - overhead;
  let start = messages.length;
  const cost = (message: Message) => estimateTokens(message) + 8;
  const anchor = messages.lastIndexOf(task);
  remaining -= cost(task);
  if (remaining < 0) throw new Error("The assignment exceeds this model's context window.");
  while (start > 0) {
    let first = start - 1;
    while (first > 0 && messages[first].role === "toolResult") first--;
    for (let i = first; i < start; i++) if (i !== anchor) remaining -= cost(messages[i]);
    if (remaining < 0) break;
    start = first;
  }
  if (start === 0) return { prompt, messages };
  if (start === messages.length) throw new Error("The latest tool batch exceeds this model's context window.");
  while (start < anchor && messages[start].role !== "user") start++;
  const tail = messages.slice(start);
  if (start > anchor) tail.unshift(task);
  return {
    prompt: `${prompt}\nEarlier context was omitted to fit this model. Recheck missing evidence before taking action.`,
    messages: tail,
  };
}
