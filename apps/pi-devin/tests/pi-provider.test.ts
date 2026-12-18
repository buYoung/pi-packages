import { expect, test, vi } from "vitest";
import { normalizeContext, type AssistantMessageEvent, type Context } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { CHAT_METHOD } from "../src/core/protocol/protobuf.ts";
import { Effect } from "effect";
import type { JsonObject } from "../src/core/types.ts";
import { memoryUsageStore } from "../src/pi/features/settings/service.ts";
import type { DevinProvider } from "../src/pi/adapters/pi/types.ts";
import { makeTestProvider, type TestProvider } from "./extension-harness.ts";
import { encodeResponse, errorStreamResponse, finalFrames, frameBytes, runSync, STATUS_METHOD, statusResponse, streamResponse, unaryResponse } from "./helpers.ts";
import { extendedCacheCatalog, providerCatalog, providerCredential, providerFixture, providerHostCredential } from "./provider-fixture.ts";

const context = (): Context => ({ systemPrompt: "Current Pi prompt", messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const zeroQuotaStatus = (): JsonObject => {
  const body = statusResponse();
  const user = body.userStatus as JsonObject;
  user.planStatus = { ...(user.planStatus as JsonObject), dailyQuotaRemainingPercent: 0 };
  return body;
};
const catalogWithCostTier = (uid: string, costTier?: string): JsonObject => ({
  clientModelConfigs: (providerCatalog.clientModelConfigs as JsonObject[]).map((config) => config.modelUid === uid ? { ...config, ...(costTier ? { modelCostTier: costTier } : {}) } : config),
});
async function collect(stream: ReturnType<Awaited<ReturnType<typeof providerFixture>>["provider"]["streamSimple"]>) {
  const events: AssistantMessageEvent[] = []; for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}
function balanced(events: AssistantMessageEvent[]) {
  expect(events[0].type).toBe("start");
  expect(events.filter((event) => event.type === "done" || event.type === "error").length).toBe(1);
  for (const kind of ["text", "thinking", "toolcall"]) expect(events.filter((event) => event.type === kind + "_start").length).toBe(events.filter((event) => event.type === kind + "_end").length);
}

test("provider UID, payload replacement, headers, signatures and usage provenance are checked in the final request/response", async () => {
  const order: string[] = [];
  const fixture = await providerFixture({ chat: (request, index) => {
    order.push("request");
    expect(request.body.chatModelUid).toBe(index === 1 ? "swe-2-high" : "swe-2-medium");
    expect(request.body.prompt).toBe("hook prompt");
    expect((request.body.configuration as JsonObject).maxTokens).toBe("5000");
    expect(request.body.clientSessionId).toBe("caller-session");
    expect(request.headers.get("x-scope")).toBe("header-value");
    expect(request.headers.get("accept-encoding")).toBe(null);
    expect(JSON.stringify(request.body).includes("No skills are configured")).toBe(false);
    return streamResponse([
      { messageId: "reply-id", deltaThinking: "thinking", deltaSignature: "opaque-native-signature", deltaSignatureType: "fixture-signature", thinkingId: "thinking-id" },
      { deltaText: "hello 😀", actualModelUid: "response-other-uid" },
      { stopReason: "STOP_REASON_STOP_PATTERN" },
      { usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5, modelUid: "usage-other-uid" } },
    ]);
  } });
  try {
    const stream = fixture.provider.streamSimple(fixture.model, normalizeContext(context()), {
      apiKey: providerCredential.sessionToken, reasoning: "high", maxTokens: 6000, sessionId: "caller-session",
      headers: { "x-scope": "header-value", "accept-encoding": null },
      onPayload: async (value) => { order.push("payload"); return { ...(value as JsonObject), prompt: "hook prompt", configuration: { ...((value as JsonObject).configuration as JsonObject), maxTokens: 5000 } }; },
      onResponse: async () => { await Promise.resolve(); order.push("response"); },
      onProviderStreamEvent: async (value) => { await Promise.resolve(); order.push("frame"); (value as JsonObject).deltaText = "observer must not alter content"; },
    });
    expect(typeof stream[Symbol.asyncIterator]).toBe("function");
    const { events, result } = await collect(stream); balanced(events);
    expect(order.slice(0, 4)).toStrictEqual(["payload", "request", "response", "frame"]);
    expect(result.content.find((block) => block.type === "text")?.text).toBe("hello 😀");
    expect(result.providerThinkingLevel).toBe("swe-2-high");
    expect(result.responseModel).toBe("response-other-uid");
    expect(result.responseId).toBe("reply-id");
    expect(result.usage.totalTokens).toBe(14);
    expect(result.diagnostics?.[0].details).toStrictEqual({ requestedUID: "swe-2-high", responseUID: "response-other-uid", usageUID: "usage-other-uid", costsUnknown: true, usageReported: true });
    const next = normalizeContext({ ...context(), messages: [...context().messages, result, { role: "user", content: "next", timestamp: 2 }] });
    // The second response uses the same fixture, but history consumption is checked with a different request UID.
    await collect(fixture.provider.streamSimple(fixture.model, next, { apiKey: providerCredential.sessionToken, reasoning: "medium", maxTokens: 6000, sessionId: "caller-session",
      headers: { "x-scope": "header-value", "accept-encoding": null },
      onPayload: (value) => ({ ...(value as JsonObject), prompt: "hook prompt", configuration: { ...((value as JsonObject).configuration as JsonObject), maxTokens: 5000 } }),
    }));
    const prompts = fixture.requests.filter((request) => request.method === CHAT_METHOD)[1].body.chatMessagePrompts as JsonObject[];
    const assistant = prompts.find((prompt) => prompt.source === "CHAT_MESSAGE_SOURCE_SYSTEM")!;
    expect(assistant.modelUid).toBe("swe-2-high");
    expect(assistant.signature).toBe("opaque-native-signature"); expect(assistant.signatureType).toBe("fixture-signature");
    expect(assistant.thinkingId).toBe("thinking-id"); expect(assistant.thinking).toBe("thinking");
    expect(fixture.fingerprintCollections()).toBe(1);
  } finally { fixture.shutdown(); }
});

test("current system/tool changes and user and tool-result images are kept in the final protobuf", async () => {
  const fixture = await providerFixture();
  const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
  const history = normalizeContext({ messages: [
    { role: "system", content: "old", toolsAdded: [{ name: "old", description: "old", parameters: { type: "object" } }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "image" }, image], timestamp: 2 },
    { role: "assistant", content: [{ type: "toolCall", id: "keep-tool-id", name: "old", arguments: {} }], api: "other-api", provider: "other", model: "other-model", timestamp: 3,
      stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: "toolResult", toolCallId: "keep-tool-id", toolName: "old", content: [{ type: "text", text: "result" }, image], isError: false, timestamp: 4 },
    { role: "system", content: "new instruction", toolsRemoved: [{ name: "old" }], toolsAdded: [{ name: "current", description: "new", parameters: { type: "object", properties: { value: { type: "string" } } } }], timestamp: 5 },
  ] });
  try {
    await collect(fixture.provider.streamSimple(fixture.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium", cacheRetention: "none" }));
    const body = fixture.requests.find((request) => request.method === CHAT_METHOD)!.body;
    expect(body.prompt as string).toMatch(/old/); expect(body.prompt as string).toMatch(/new instruction/);
    expect((body.tools as JsonObject[]).map((tool) => tool.name)).toStrictEqual(["current"]);
    const prompts = body.chatMessagePrompts as JsonObject[];
    expect((prompts[0].images as JsonObject[])[0].base64Data).toBe(image.data);
    expect((prompts[2].images as JsonObject[])[0].base64Data).toBe(image.data);
    expect((prompts[1].toolCalls as JsonObject[])[0].id).toBe("keep-tool-id"); expect(prompts[2].toolCallId).toBe("keep-tool-id");
    expect(prompts.every((prompt) => prompt.promptCacheOptions === undefined)).toBe(true);
  } finally { fixture.shutdown(); }
});

test("images past 6 MiB of request are reduced when first sent, and a request too large without them is a context overflow", async () => {
  const MiB = 1024 * 1024;
  // 2.25 MiB of PNG-signed bytes is 3 MiB of Base64; four of them are more than Devin's 10 MiB request limit.
  const large = (index: number) => { const bytes = Buffer.alloc(2.25 * MiB, index); Buffer.from("89504e470d0a1a0a", "hex").copy(bytes); return bytes.toString("base64"); };
  const small = { base64Data: "iVBORw0KGgo=", mimeType: "image/png" as const };
  const reduced: string[] = [];
  const fixture = await providerFixture({ imageCompressor: { reduce: (image) => Effect.sync(() => {
    reduced.push(image.base64Data);
    return { image: small, originalWidth: 2000, originalHeight: 1500, width: 1000, height: 750 };
  }) } });
  const images = [1, 2, 3, 4].map(large);
  try {
    const history = normalizeContext({ messages: images.map((data, index) => ({ role: "user" as const, content: [{ type: "text" as const, text: `shot ${index}` }, { type: "image" as const, mimeType: "image/png", data }], timestamp: index })) });
    const { result } = await collect(fixture.provider.streamSimple(fixture.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
    expect(result.stopReason).toBe("stop");
    // The first image fits under 6 MiB; the second would reach it with the message text, so it and each later one are
    // reduced, and the request fits without changing the first.
    expect(reduced).toStrictEqual(images.slice(1));
    const prompts = fixture.requests.find((request) => request.method === CHAT_METHOD)!.body.chatMessagePrompts as JsonObject[];
    expect(prompts.map((prompt) => (prompt.images as JsonObject[])[0].base64Data)).toStrictEqual([images[0], small.base64Data, small.base64Data, small.base64Data]);
    expect(prompts[0].prompt).toBe("shot 0");
    expect(prompts[1].prompt).toMatch(/^shot 1\n\[Image scaled from 2000x1500 to 1000x750 /);

    const tooLarge = normalizeContext({ messages: [{ role: "user", content: "x".repeat(11 * MiB), timestamp: 1 }] });
    const failed = await collect(fixture.provider.streamSimple(fixture.model, tooLarge, { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
    expect(failed.result.stopReason).toBe("error");
    expect(isContextOverflow(failed.result)).toBe(true);
    expect(fixture.chatCalls()).toBe(1);
  } finally { fixture.shutdown(); }
});

test("a failed partial tool and a truncated stream do not become success and content events are closed", async () => {
  for (const response of [
    errorStreamResponse("internal", "failed after partial", [{ deltaText: "PARTIAL", deltaToolCalls: [{ id: "call", name: "current", argumentsJson: '{"x":1}' }] }]),
    new Response(new Uint8Array(frameBytes(encodeResponse({ deltaText: "truncated" }))), { headers: { "content-type": "application/connect+proto" } }),
  ]) {
    const fixture = await providerFixture({ chat: () => response });
    try {
      const { events, result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
      balanced(events); expect(result.stopReason).toBe("error"); expect(fixture.chatCalls()).toBe(1);
    } finally { fixture.shutdown(); }
  }
});

test("host retries stay in one run and no request limit stops them", async () => {
  const fixture = await providerFixture({ chat: () => Response.json({}, { status: 429 }) });
  runSync(fixture.runs.begin("agent")); runSync(fixture.runs.agentStarted);
  try {
    for (let i = 0; i < 12; i++) {
      if (i) runSync(fixture.runs.agentStarted);
      const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
      expect(result.stopReason).toBe("error");
    }
    expect(fixture.chatCalls()).toBe(12);
    const bodies = fixture.requests.filter((request) => request.method === CHAT_METHOD).map((request) => request.body);
    expect(new Set(bodies.map((body) => body.executionId)).size).toBe(1);
    expect(new Set(bodies.map((body) => body.cascadeId)).size).toBe(1);
    expect((bodies[0].trajectoryReference as JsonObject).stepType).toBe("CORTEX_STEP_TYPE_USER_INPUT");
    expect((bodies[1].trajectoryReference as JsonObject).stepType).toBe(undefined);
  } finally { fixture.shutdown(); }
});

const socketError = (message: string, code: string) => () => Promise.reject(Object.assign(new Error(message), { code }));
const withoutEndStream = () => new Response(new Uint8Array(frameBytes(encodeResponse({ deltaText: "partial" }))), { headers: { "content-type": "application/connect+proto" } });
for (const [name, chat, retryable] of [
  ["a refused connection", socketError("connect ECONNREFUSED 35.223.238.178:443", "ECONNREFUSED"), true],
  ["a reset connection", socketError("read ECONNRESET", "ECONNRESET"), true],
  ["a broken pipe", socketError("write EPIPE", "EPIPE"), true],
  ["a connect timeout", socketError("connect ETIMEDOUT 35.223.238.178:443", "ETIMEDOUT"), true],
  ["a stream that ends without EndStream", withoutEndStream, true],
  ["a Connect unavailable error", () => errorStreamResponse("unavailable", "upstream busy"), true],
  ["an HTTP 503 response", () => Response.json({ code: "overloaded_backend", message: "try later" }, { status: 503 }), true],
  ["a TLS certificate failure", socketError("self-signed certificate", "DEPTH_ZERO_SELF_SIGNED_CERT"), false],
  ["a Connect internal error", () => errorStreamResponse("internal", "model failed"), false],
] as const) test(`${name} ${retryable ? "is" : "is not"} reported as a retryable connection error`, async () => {
  const fixture = await providerFixture({ chat });
  try {
    const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage!.startsWith("Connection error (")).toBe(retryable);
    if (retryable) expect(isRetryableAssistantError(result)).toBe(true);
  } finally { fixture.shutdown(); }
});

test("the account check runs before every request outside Pi's credential lock, and refresh no longer repeats it", async () => {
  const fixture = await providerFixture({ statusFailure: (index) => index === 2 ? Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })) : undefined });
  const statusCalls = () => fixture.requests.filter((request) => request.method === STATUS_METHOD).length;
  const run = () => collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
  try {
    expect((await run()).result.stopReason).toBe("stop");
    expect(statusCalls()).toBe(1);
    // An unreachable check keeps the account from the previous check, and the request is still sent.
    expect((await run()).result.stopReason).toBe("stop");
    expect(statusCalls()).toBe(2);
    expect(fixture.chatCalls()).toBe(2);
    // Pi calls refresh under the shared auth.json lock once the check interval passes; a process that already checked does not wait on the network.
    await fixture.provider.auth.oauth!.refresh(providerHostCredential, new AbortController().signal);
    expect(statusCalls()).toBe(2);
  } finally { fixture.shutdown(); }
});

test("a free-tier catalog model can run at zero quota, while paid or unknown-cost models stay blocked", async () => {
  const runWithCatalog = async (catalog: JsonObject) => {
    const fixture = await providerFixture({ status: zeroQuotaStatus(), catalog });
    try {
      const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
      return { result, chatCalls: fixture.chatCalls() };
    } finally { fixture.shutdown(); }
  };
  const free = await runWithCatalog(catalogWithCostTier("swe-2-medium", "MODEL_COST_TIER_FREE"));
  expect(free.result.stopReason).toBe("stop");
  expect(free.chatCalls).toBe(1);
  for (const catalog of [catalogWithCostTier("swe-2-medium", "MODEL_COST_TIER_HIGH"), catalogWithCostTier("swe-2-medium")]) {
    const blocked = await runWithCatalog(catalog);
    expect(blocked.result.stopReason).toBe("error");
    expect(blocked.result.errorMessage).toMatch(/reported quota is 0/);
    expect(blocked.chatCalls).toBe(0);
  }
});

test("a payload hook cannot switch a free-tier selection to a paid model at zero quota", async () => {
  const catalog = {
    clientModelConfigs: (providerCatalog.clientModelConfigs as JsonObject[]).map((config) => ({
      ...config,
      ...(config.modelUid === "swe-2-medium" ? { modelCostTier: "MODEL_COST_TIER_FREE" } : {}),
      ...(config.modelUid === "swe-2-high" ? { modelCostTier: "MODEL_COST_TIER_HIGH" } : {}),
    })),
  };
  const fixture = await providerFixture({ status: zeroQuotaStatus(), catalog });
  try {
    const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), {
      apiKey: providerCredential.sessionToken, reasoning: "medium",
      onPayload: (value) => ({ ...(value as JsonObject), chatModelUid: "swe-2-high" }),
    }));
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/reported quota is 0/);
    expect(fixture.chatCalls()).toBe(0);
  } finally { fixture.shutdown(); }
});

test("the quota is shared between Pi processes for the same credential, newest first, and never shown for another credential or after logout", async () => {
  let percent = 90;
  const fixture = await providerFixture({ statusFailure: () => {
    const body = statusResponse() as { userStatus: { planStatus: JsonObject } };
    body.userStatus.planStatus.dailyQuotaRemainingPercent = percent--;
    return unaryResponse(STATUS_METHOD, body);
  } });
  // One store stands for the shared file; each provider stands for a separate Pi process such as a subagent.
  const store = memoryUsageStore(), clock = { now: 1_000 }, providers: TestProvider[] = [];
  const refresh = (credential: typeof providerHostCredential | undefined) => ({ credential, allowNetwork: credential !== undefined, force: true,
    signal: new AbortController().signal, publish: async (value: { update?: () => void }) => { value.update?.(); return true; } });
  const open = async (credential = providerHostCredential) => {
    let notices = 0;
    const opened = makeTestProvider({ ...fixture.dependencies, accountUsage: store, now: () => clock.now, onAccountUsage: () => Effect.sync(() => { notices++; }) });
    providers.push(opened);
    await opened.provider.refreshModels(refresh(credential));
    return { provider: opened.provider, usage: opened.accountUsage, notices: () => notices };
  };
  const ask = (provider: DevinProvider) => collect(provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
  try {
    const lead = await open(), child = await open();
    expect(lead.usage()).toBe(undefined);
    // A request in another process records the quota; the lead shows it without sending a request itself.
    expect((await ask(child.provider)).result.stopReason).toBe("stop");
    expect(lead.usage()?.dailyRemainingPercent).toBe(90);
    const leadNotices = lead.notices();
    clock.now = 2_000;
    expect((await ask(lead.provider)).result.stopReason).toBe("stop");
    expect(lead.notices()).toBeGreaterThan(leadNotices);
    expect([lead.usage()?.dailyRemainingPercent, child.usage()?.dailyRemainingPercent]).toStrictEqual([89, 89]);
    // Another credential never sees this quota, and logout hides it.
    const other = await open({ ...providerHostCredential, access: "another-fake-session" });
    expect(other.usage()).toBe(undefined);
    await lead.provider.refreshModels(refresh(undefined));
    expect(lead.usage()).toBe(undefined);
  } finally { for (const opened of [fixture, ...providers]) opened.shutdown(); }
});

test("an unreachable first account check fails the request with a retryable connection error", async () => {
  const fixture = await providerFixture({ statusFailure: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" })) });
  try {
    const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
    expect(result.errorMessage).toBe("Connection error (connect ECONNREFUSED 127.0.0.1:9)");
    expect(isRetryableAssistantError(result)).toBe(true);
    expect(fixture.chatCalls()).toBe(0);
  } finally { fixture.shutdown(); }
});

for (const timeoutMs of [undefined, 5000]) test(`provider ${timeoutMs ?? "default 90000"}ms limit ends the final fetch signal`, async (context) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); context.onTestFinished(() => { vi.useRealTimers(); });
  let finalSignal!: AbortSignal;
  const expected = timeoutMs ?? 90000;
  const fixture = await providerFixture({ chat: (request) => {
    finalSignal = request.signal;
    vi.advanceTimersByTime(expected - 1); expect(finalSignal.aborted).toBe(false);
    vi.advanceTimersByTime(1); expect(finalSignal.aborted).toBe(true);
    return new Promise(() => {});
  } });
  try {
    const { result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext({ messages: [{ role: "user", content: "timeout", timestamp: 1 }] }), { apiKey: providerCredential.sessionToken, reasoning: "medium", timeoutMs }));
    expect(result.stopReason).toBe("error"); expect(result.errorMessage!).toMatch(new RegExp(String(expected)));
  } finally { fixture.shutdown(); }
});

test("even an uncooperative provider event observer ends on caller cancel and makes no further request", async () => {
  const controller = new AbortController(); const fixture = await providerFixture({ chat: () => streamResponse(finalFrames("partial")) });
  try {
    const { events, result } = await collect(fixture.provider.streamSimple(fixture.model, normalizeContext(context()), {
      apiKey: providerCredential.sessionToken, reasoning: "medium", signal: controller.signal,
      onProviderStreamEvent: () => { controller.abort(); return new Promise(() => {}); },
    }));
    balanced(events); expect(result.stopReason).toBe("aborted"); expect(fixture.chatCalls()).toBe(1);
  } finally { fixture.shutdown(); }
});

test("payload identity changes and missing permission fail before the inference request", async () => {
  const fixture = await providerFixture();
  try {
    const result = await fixture.provider.streamSimple(fixture.model, normalizeContext(context()), {
      apiKey: providerCredential.sessionToken, reasoning: "medium", onPayload: (value) => ({ ...(value as JsonObject), cascadeId: "replacement" }),
    }).result();
    expect(result.stopReason).toBe("error"); expect(fixture.chatCalls()).toBe(0);
  } finally { fixture.shutdown(); }
  const denied = await providerFixture({ status: { userStatus: { userId: "offline-user-id", planStatus: { planInfo: { devinInfo: { canUseCli: false } } } } } });
  try {
    const result = await denied.provider.streamSimple(denied.model, normalizeContext(context()), { apiKey: providerCredential.sessionToken, reasoning: "medium" }).result();
    expect(result.stopReason).toBe("error"); expect(result.errorMessage!).toMatch(/may use the CLI/); expect(denied.chatCalls()).toBe(0);
  } finally { denied.shutdown(); }
});

test("prompt cache: by default only the newest user or tool result is marked EPHEMERAL, and long is sent only for 24h catalog models", async () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const history = normalizeContext({ messages: [
    { role: "user", content: "cache me", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "cache-tool", name: "lookup", arguments: {} }], api: "other-api", provider: "other", model: "other",
      stopReason: "toolUse", usage, timestamp: 2 },
    { role: "toolResult", toolCallId: "cache-tool", toolName: "lookup", content: [{ type: "text", text: "result" }], isError: false, timestamp: 3 },
  ] });
  const marks = (body: JsonObject) => (body.chatMessagePrompts as JsonObject[]).map((prompt) => [prompt.source, (prompt.promptCacheOptions as JsonObject | undefined)?.type ?? null]);
  const expected = [["CHAT_MESSAGE_SOURCE_USER", null], ["CHAT_MESSAGE_SOURCE_SYSTEM", null], ["CHAT_MESSAGE_SOURCE_TOOL", "CACHE_CONTROL_TYPE_EPHEMERAL"]];
  const plain = await providerFixture();
  try {
    await collect(plain.provider.streamSimple(plain.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium" }));
    expect(marks(plain.requests.find((request) => request.method === CHAT_METHOD)!.body)).toStrictEqual(expected);
    const before = plain.requests.length;
    const previousEnv = process.env.PI_CACHE_RETENTION;
    try {
      process.env.PI_CACHE_RETENTION = "long";
      // Like Pi's built-in providers, retention is decided by option → provider env → process env.
      for (const options of [{ cacheRetention: "long" as const }, { env: { PI_CACHE_RETENTION: "long" } }, {}]) {
        const rejected = await plain.provider.streamSimple(plain.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium", ...options }).result();
        expect(rejected.stopReason).toBe("error"); expect(rejected.errorMessage!).toMatch(/Long cache lifetime is not confirmed/);
      }
      expect(plain.requests.length).toBe(before);
      const caller = await plain.provider.streamSimple(plain.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium", cacheRetention: "short" }).result();
      expect(caller.stopReason, caller.errorMessage ?? "unexpected finish").toBe("stop");
      expect(marks(plain.requests.filter((request) => request.method === CHAT_METHOD).at(-1)!.body)).toStrictEqual(expected);
    } finally {
      if (previousEnv === undefined) delete process.env.PI_CACHE_RETENTION; else process.env.PI_CACHE_RETENTION = previousEnv;
    }
  } finally { plain.shutdown(); }
  const extended = await providerFixture({ catalog: extendedCacheCatalog });
  try {
    expect(extended.model.id).toMatch(/^gpt-5.5/);
    const accepted = await extended.provider.streamSimple(extended.model, history, { apiKey: providerCredential.sessionToken, reasoning: "medium", cacheRetention: "long" }).result();
    expect(accepted.stopReason, accepted.errorMessage ?? "unexpected finish").toBe("stop");
    const body = extended.requests.find((request) => request.method === CHAT_METHOD)!.body;
    expect(body.chatModelUid).toBe("gpt-5-5-medium");
    expect(marks(body)).toStrictEqual(expected);
    expect("systemPromptCacheOptions" in body).toBe(false);
  } finally { extended.shutdown(); }
});
