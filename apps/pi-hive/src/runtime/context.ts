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

function textTokens(text: string) {
  // ASCII averages ~4 chars/token; non-ASCII scripts (e.g. Korean/CJK) often need ~1.5 tokens/char.
  const utf8 = Buffer.byteLength(text, "utf8");
  const nonAscii = Math.max(0, Math.floor((utf8 - text.length) / 2));
  const ascii = Math.max(0, text.length - nonAscii);
  return Math.ceil(ascii / 4 + nonAscii * 1.5);
}

function contentTokens(content: unknown): number {
  if (typeof content === "string") return textTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ("text" in part && typeof part.text === "string") total += textTokens(part.text);
    else if ("thinking" in part && typeof part.thinking === "string") total += textTokens(part.thinking);
    else if ("arguments" in part) total += textTokens(JSON.stringify(part.arguments ?? {}));
  }
  return total;
}

function messageTokens(message: Message) {
  return Math.max(estimateTokens(message), contentTokens(message.content)) + 8;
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
  const baseOverhead = textTokens(prompt) + textTokens(JSON.stringify(tools)) + 128;
  const baseCosts = messages.map(messageTokens);
  // Calibrate proportionally against the latest measured prompt tokens so hidden provider
  // overhead or dense tokenizations do not overflow the model's context window.
  let scale = 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !m.usage) continue;
    const measured = (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
    if (measured <= 0) continue;
    let estimated = baseOverhead;
    for (let j = 0; j < i; j++) estimated += baseCosts[j];
    if (measured > estimated) scale = Math.min(4, measured / Math.max(1, estimated));
    break;
  }
  const overhead = Math.ceil(baseOverhead * scale);
  const cost = (index: number) => Math.ceil(baseCosts[index] * scale);
  let remaining = window - reserve - overhead;
  let start = messages.length;
  const anchor = messages.lastIndexOf(task);
  remaining -= cost(anchor);
  if (remaining < 0) throw new Error("The assignment exceeds this model's context window.");
  while (start > 0) {
    let first = start - 1;
    while (first > 0 && messages[first].role === "toolResult") first--;
    for (let i = first; i < start; i++) if (i !== anchor) remaining -= cost(i);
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
