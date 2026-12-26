import type { Message, Tool } from "@earendil-works/pi-ai";
import {
  type BuildSystemPromptOptions,
  convertToLlm,
  type ExtensionContext,
  estimateTokens,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";

// Only before_agent_start has structured project context. A tool context exposes
// the full rendered parent prompt, including unrelated skills and agent tools.
type ProjectContext = Pick<BuildSystemPromptOptions, "contextFiles" | "toolGuidelines">;
const projects = new WeakMap<ExtensionContext["sessionManager"], ProjectContext>();

export function rememberWorkerContext(ctx: ExtensionContext, options: ProjectContext = {}) {
  projects.set(ctx.sessionManager, { contextFiles: options.contextFiles, toolGuidelines: options.toolGuidelines });
}

export function workerContextPrompt(host: ExtensionContext, tools: Tool[]) {
  const { contextFiles, toolGuidelines } = projects.get(host.sessionManager) ?? {};
  return [
    ...(contextFiles ?? []).map(
      ({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    ),
    ...tools.flatMap(({ name }) => toolGuidelines?.[name] ?? []),
  ].join("\n\n");
}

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
  const budget = window - reserve - overhead;
  const anchor = messages.lastIndexOf(task);
  const anchorCost = cost(anchor);
  if (budget - anchorCost < 0) throw new Error("The assignment exceeds this model's context window.");
  let totalCost = anchorCost;
  for (let i = 0; i < messages.length; i++) if (i !== anchor) totalCost += cost(i);
  if (totalCost <= budget) return { prompt, messages };
  const notice: Message = {
    role: "user",
    content: "Earlier context was omitted to fit this model. Recheck missing evidence before taking action.",
    timestamp: task.timestamp,
  };
  const noticeCost = Math.ceil(messageTokens(notice) * scale);
  const maxBudget = Math.max(0, budget - anchorCost - noticeCost);
  // Drop in chunks (~70% target) so long turns do not thrash prompt caches on every turn.
  const targetBudget = Math.max(0, Math.floor(budget * 0.7) - anchorCost - noticeCost);
  let used = 0;
  let start = messages.length;
  while (start > 0) {
    let first = start - 1;
    while (first > 0 && messages[first].role === "toolResult") first--;
    let batchCost = 0;
    for (let i = first; i < start; i++) if (i !== anchor) batchCost += cost(i);
    const limit = start === messages.length ? maxBudget : targetBudget;
    if (used + batchCost > limit) break;
    used += batchCost;
    start = first;
  }
  if (start === messages.length) throw new Error("The latest tool batch exceeds this model's context window.");
  while (start < anchor && messages[start].role !== "user") start++;
  const tail = messages.slice(start);
  const kept = start > anchor ? [task, notice, ...tail] : [notice, ...tail];
  return {
    prompt,
    messages: kept,
  };
}
