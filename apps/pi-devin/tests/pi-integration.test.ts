import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { InMemoryCredentialStore, InMemoryModelsStore, normalizeContext } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEVIN_COMMAND_NAME } from "../src/pi/adapters/pi/manifest.ts";
import { DevinPanel } from "../src/pi/adapters/pi/ui/devin-panel.ts";
import { FusionPicker } from "../src/pi/adapters/pi/ui/fusion-picker.ts";
import { USAGE_STATUS_KEY } from "../src/pi/adapters/pi/usage-status.ts";
import { fileDisplaySettings, fileFusionSettings, fileUsageStore } from "../src/pi/adapters/storage/files.ts";
import { accountUsagePath, devinSettingsPath, fusionSettingsPath } from "../src/pi/adapters/storage/settings-files.ts";
import { DEFAULT_PREFERENCES, memoryDisplaySettings, memoryFusionSettings, memoryUsageStore } from "../src/pi/features/settings/service.ts";
import { formatTokens, progressBar, relativeTime, remainingTone, sessionUsage, usageReport, usageStatusText } from "../src/pi/features/usage/report.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FUSION_MODEL_ID } from "../src/pi/features/catalog/constants.ts";
import type { DevinModel } from "../src/pi/features/catalog/types.ts";
import { PACKAGE_ROOT } from "../src/package.ts";
import { extensionArgs } from "../src/pi/features/sidekick/command.ts";
import { FUSION_CHILD_ENV, SIDEKICK_REPORT_MESSAGE } from "../src/pi/features/sidekick/prompts.ts";
import { SIDEKICK_REPORT_CHAR_LIMIT } from "../src/pi/features/sidekick/report.ts";
import type { SidekickLauncherShape } from "../src/pi/features/sidekick/types.ts";
import type { DevinProvider } from "../src/pi/adapters/pi/types.ts";
import { DEVIN_STATE_ENTRY } from "../src/pi/features/runs/entry.ts";
import { registerTestExtension, type TestOptions } from "./extension-harness.ts";
import { CHAT_METHOD } from "../src/core/protocol/protobuf.ts";
import type { JsonObject } from "../src/core/types.ts";
import { failWith } from "../src/core/validation.ts";
import { errorStreamResponse, finalFrames, MODELS_METHOD, runSync, streamResponse } from "./helpers.ts";
import { providerCatalog, providerCredential, providerFixture, providerHostCredential, type CapturedProviderRequest } from "./provider-fixture.ts";

const usageFrame = { usage: { inputTokens: 3, outputTokens: 2 } };
const callFrames = (id: string, name: string, args: JsonObject) => [
  { deltaToolCalls: [{ id, name, argumentsJson: JSON.stringify(args) }] }, { stopReason: "STOP_REASON_FUNCTION_CALL" }, usageFrame,
];


/** Fake sidekick child Pi that only exchanges RPC JSONL. Real Pi runs are checked separately by host-contract. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly commands: JsonObject[] = [];
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly stdin: Writable;
  constructor(script: (command: JsonObject, child: FakeChild) => void) {
    super();
    let buffer = "";
    this.stdin = new Writable({ write: (chunk, _encoding, callback) => {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const command = JSON.parse(buffer.slice(0, index)) as JsonObject;
        buffer = buffer.slice(index + 1);
        this.commands.push(command);
        script(command, this);
      }
      callback();
    } });
  }
  send(record: JsonObject) { this.stdout.write(JSON.stringify(record) + "\n"); }
  /** Ends one child run. The last assistant text is returned in the get_last_assistant_text response. */
  settle(text: string, options: { tools?: string[]; aborted?: boolean } = {}) {
    for (const tool of options.tools ?? []) this.send({ type: "tool_execution_start", toolName: tool, toolCallId: tool });
    this.send({ type: "message_end", message: { role: "assistant", stopReason: options.aborted ? "aborted" : "stop" } });
    this.lastText = text;
    this.send({ type: "agent_settled", aborted: options.aborted === true });
  }
  lastText = "";
  kill(signal?: string) { this.signalCode = signal ?? "SIGTERM"; queueMicrotask(() => this.emit("close", null, this.signalCode)); return true; }
}
function fakeSidekick(script: (command: JsonObject, child: FakeChild) => void) {
  const spawned: { command: string; args: string[]; options: { cwd?: string; env?: Record<string, string | undefined> }; child: FakeChild }[] = [];
  const respond = (command: JsonObject, child: FakeChild) => {
    if (command.type === "get_last_assistant_text") child.send({ type: "response", id: command.id, command: command.type, success: true, data: { text: child.lastText } });
    else script(command, child);
  };
  const spawn = ((command: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => {
    const child = new FakeChild(respond);
    spawned.push({ command, args, options, child });
    return child;
  }) as unknown as SidekickLauncherShape["spawn"];
  return { spawned, launcher: { spawn, resolveCommand: Effect.succeed({ command: "fake-pi", args: ["fake-cli.js"] }) } };
}
const waitUntil = async (predicate: () => boolean, label: string) => {
  for (let attempt = 0; attempt < 500 && !predicate(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(predicate(), label).toBeTruthy();
};

/** Loads the Devin extension through the public loader, AgentSession and OAuth, and finds the Pi-style Fusion model. */
async function fusionSession(chat: (request: CapturedProviderRequest, index: number) => Response | Promise<Response>,
  sidekick?: TestOptions["sidekick"], catalog?: JsonObject) {
  const directory = await mkdtemp(join(tmpdir(), "pi-devin-fusion-"));
  const fixture = await providerFixture({ chat, catalog });
  fixture.shutdown();
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: join(directory, "models.json"),
    modelsStore: new InMemoryModelsStore(), refreshOnCreate: false, allowModelNetwork: false });
  const settings = SettingsManager.inMemory({ defaultProjectTrust: "never", cacheWarming: "off",
    compaction: { enabled: false }, retry: { enabled: false } });
  let extension!: ReturnType<typeof registerTestExtension>, ready!: () => void;
  const restored = new Promise<void>((resolve) => { ready = resolve; });
  const fusionSettings = memoryFusionSettings(), devinSettings = memoryDisplaySettings();
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, "agent"), settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Use the declared tools.", extensionFactories: [(pi) => {
      extension = registerTestExtension(pi, { ...fixture.dependencies, fusionSettings, devinSettings,
        sidekick: { agentDir: () => join(directory, "agent"), ...sidekick } });
      const { provider } = extension;
      const refresh = provider.refreshModels;
      provider.refreshModels = async (context) => { await refresh(context); if (!context.allowNetwork) ready(); };
    }],
  });
  await loader.reload(); expect(loader.getExtensions().errors).toStrictEqual([]);
  let additions = 0;
  const tool: ToolDefinition = { name: "fixture_add", label: "Fixture", description: "Add two controlled numbers",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    execute: async (_id, args) => { additions++; const value = args as { a: number; b: number }; return { content: [{ type: "text", text: String(value.a + value.b) }], details: {} }; },
  };
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: join(directory, "agent"), modelRuntime: runtime, model: fixture.model,
    // The sidekick must be in the allowlist (like `--tools`) for the extension to activate it.
    thinkingLevel: "medium", settingsManager: settings, sessionManager: manager, resourceLoader: loader, tools: [tool.name, "devin_sidekick"], customTools: [tool],
  });
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => { errors.push(error.error); } });
  await restored;
  await runtime.login("devin", "oauth", { notify: () => {}, prompt: async (prompt) => prompt.type === "select" ? "manual" : "ordinary-fusion-code" });
  expect((await runtime.refresh({ providers: ["devin"], allowNetwork: true, force: true })).errors.size).toBe(0);
  const fusion = runtime.getModels("devin").find((model) => model.id === FUSION_MODEL_ID) as DevinModel;
  expect(fusion, "fusion model").toBeTruthy();
  const chats = () => fixture.requests.filter((entry) => entry.method === CHAT_METHOD);
  return { directory, fixture, runtime, session, manager, errors, fusion, fusionSettings, devinSettings, chats, additions: () => additions, extension: () => extension,
    dispose: async () => { extension?.shutdown(); session.dispose(); await rm(directory, { recursive: true, force: true }); } };
}

test("public loader → OAuth → model/thinking → tool results, host retry and env headers are wired end to end", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-devin-e2e-"));
  const fixture = await providerFixture({ chat: (request, index) => {
    if (index <= 3) expect(request.body.chatModelUid).toBe("swe-2-high");
    if (index === 1) return streamResponse([
      { deltaThinking: "plan", deltaSignature: "native-signature", deltaSignatureType: "native-kind" },
      { deltaToolCalls: [{ id: "actual-tool", name: "fixture_add", argumentsJson: '{"a":1,"b":2}' }] },
      { stopReason: "STOP_REASON_FUNCTION_CALL" }, { usage: { inputTokens: 3, outputTokens: 2 } },
    ]);
    if (index === 2) return errorStreamResponse("resource_exhausted", "HTTP 429", [
      { deltaText: "failed partial", deltaToolCalls: [{ id: "failed-tool", name: "fixture_add", argumentsJson: '{"a":9,"b":9}' }] },
    ]);
    if (index === 4) expect(request.headers.get("x-env")).toBe("request-override");
    return streamResponse(finalFrames("done"));
  } });
  fixture.shutdown();
  const credentials = new InMemoryCredentialStore(), modelsStore = new InMemoryModelsStore();
  const configPath = join(directory, "models.json");
  const runtime = await ModelRuntime.create({ credentials, modelsPath: configPath, modelsStore, refreshOnCreate: false, allowModelNetwork: false });
  expect(runtime.getProvider("devin"), "ID collision in the default registry under test").toBe(undefined);
  const settings = SettingsManager.inMemory({ defaultProjectTrust: "never", cacheWarming: "off",
    compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
  });
  const events: string[] = [], errors: string[] = [];
  const thinkingContexts: (string | undefined)[] = [];
  let provider!: DevinProvider, extension!: ReturnType<typeof registerTestExtension>, ready!: () => void;
  const restored = new Promise<void>((resolve) => { ready = resolve; });
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, "agent"), settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Only use the declared fixture tool.", extensionFactories: [(pi) => {
      extension = registerTestExtension(pi, fixture.dependencies);
      provider = extension.provider;
      const refresh = provider.refreshModels;
      provider.refreshModels = async (context) => { await refresh(context); if (!context.allowNetwork) ready(); };
      pi.on("agent_start", () => { events.push("start"); });
      pi.on("agent_end", () => { events.push("end"); });
      pi.on("agent_settled", () => { events.push("settled"); });
      pi.on("thinking_level_select", (_event, context) => { thinkingContexts.push(context.thinkingLevel); });
    }],
  });
  await loader.reload(); expect(loader.getExtensions().errors).toStrictEqual([]);
  let toolExecutions = 0;
  const tool: ToolDefinition = { name: "fixture_add", label: "Fixture", description: "Add two controlled numbers",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    execute: async (_id, args) => { toolExecutions++; const value = args as { a: number; b: number }; return { content: [{ type: "text", text: String(value.a + value.b) }], details: {} }; },
  };
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: join(directory, "agent"), modelRuntime: runtime, model: fixture.model,
    thinkingLevel: "medium", settingsManager: settings, sessionManager: manager, resourceLoader: loader, tools: [tool.name], customTools: [tool],
  });
  try {
    await session.bindExtensions({ mode: "print", onError: (error) => { errors.push(error.error); } });
    await restored;
    expect(runtime.getProviders().filter((entry) => entry.id === "devin").length).toBe(1);
    expect(runtime.getProvider("devin")!.auth.oauth).toBeTruthy(); expect(runtime.getProvider("devin")!.auth.apiKey).toBe(undefined);
    await runtime.login("devin", "oauth", { notify: () => {}, prompt: async (prompt) => prompt.type === "select" ? "manual" : "ordinary-e2e-code" });
    const refresh = await runtime.refresh({ providers: ["devin"], allowNetwork: true, force: true });
    expect(refresh.aborted).toBe(false); expect(refresh.errors.size).toBe(0);
    const model = runtime.getModels("devin").find((model) => model.id === "swe-2")!;
    await session.setModel(model); session.setThinkingLevel("high");
    await waitUntil(() => thinkingContexts.at(-1) === "high", "thinking level event reaches extensions");
    // Pi event contexts expose the effective thinking level the status line uses.
    expect(thinkingContexts.at(-1)).toBe("high");
    await session.prompt("Add one and two.");
    expect(errors).toStrictEqual([]);
    expect(toolExecutions).toBe(1); expect(fixture.chatCalls()).toBe(3);
    expect(events).toStrictEqual(["start", "end", "start", "end", "settled"]);
    expect(session.getLastAssistantText()).toBe("done");
    const requests = fixture.requests.filter((entry) => entry.method === CHAT_METHOD);
    expect(new Set(requests.map((entry) => entry.body.executionId)).size).toBe(1);
    expect(requests.every((entry) => entry.body.clientSessionId === manager.getSessionId())).toBe(true);
    const finalPrompts = requests[2].body.chatMessagePrompts as JsonObject[];
    expect(finalPrompts.filter((entry) => entry.toolCallId === "actual-tool").length).toBe(1);
    expect(JSON.stringify(finalPrompts).includes("failed-tool")).toBe(false);
    const assistant = finalPrompts.find((entry) => Array.isArray(entry.toolCalls))!;
    expect(assistant.modelUid).toBe("swe-2-high"); expect(assistant.signature).toBe("native-signature");
    const state = runSync(extension.runs.snapshot); expect(state.execution!.settled).toBe(true);
    const stored = manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === DEVIN_STATE_ENTRY);
    expect(stored.length > 0).toBeTruthy();
    expect(JSON.stringify(stored).includes(providerCredential.sessionToken)).toBe(false);
    expect(manager.getSessionFile()).toBeTruthy(); expect(await readFile(manager.getSessionFile()!, "utf8")).toMatch(/pi-devin.state.v1/);
    // Pi 1.3's per-request env is consumed by per-model header resolution.
    // Provider-level OAuth headers are resolved earlier through credential.env, which is a different contract.
    await writeFile(configPath, JSON.stringify({ providers: { devin: { modelOverrides: { [model.id]: { headers: { "x-env": "$REQUEST_LABEL" } } } } } }));
    await runtime.refresh({ providers: ["devin"], allowNetwork: false });
    const modelWithHeader = runtime.getModel("devin", model.id)!;
    const answer = await runtime.completeSimple(modelWithHeader, { messages: [{ role: "user", content: "env", timestamp: 2 }] }, { reasoning: "medium", env: { REQUEST_LABEL: "request-override" } });
    expect(answer.stopReason, answer.errorMessage ?? "unexpected finish").toBe("stop"); expect(fixture.chatCalls()).toBe(4);
    runSync(extension.runs.finish);
    runtime.registerNativeProvider({ ...provider });
    await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
    expect(errors.length).toBe(1); expect(errors[0]).toMatch(/collides/);
    const before = fixture.chatCalls();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
    const closed = await provider.streamSimple(fixture.model, normalizeContext({ messages: [] }), { apiKey: providerCredential.sessionToken }).result();
    expect(closed.stopReason).toBe("aborted"); expect(fixture.chatCalls()).toBe(before);
  } finally {
    extension?.shutdown(); session.dispose(); await rm(directory, { recursive: true, force: true });
  }
});

test("Pi-style Fusion: the child Pi sidekick runs with the lead's tools and session scope, returns its report as the tool result and is reused within the session", { timeout: 30_000 }, async () => {
  let handoffs = 0;
  const fake = fakeSidekick((command, child) => {
    if (command.type === "prompt") setImmediate(() => child.settle(`sidekick report ${++handoffs}`, { tools: ["fixture_add"] }));
  });
  const f = await fusionSession((_request, index) => {
    switch (index) {
      case 1: return streamResponse(callFrames("lead-1", "devin_sidekick", { message: "Add 1 and 2 with fixture_add." }));
      case 3: return streamResponse(callFrames("lead-3", "devin_sidekick", { message: "Report the earlier sum again." }));
      default: return streamResponse(finalFrames(`lead done ${index}`));
    }
  }, { launcher: fake.launcher });
  try {
    const { session } = f;
    expect(session.getActiveToolNames().includes("devin_sidekick")).toBe(false);
    await session.setModel(f.fusion); session.setThinkingLevel("high");
    expect(session.getActiveToolNames().sort()).toStrictEqual(["devin_sidekick", "fixture_add"]);
    await session.prompt("Use your sidekick to add one and two.");
    await session.prompt("Ask the sidekick again.");
    expect(f.errors).toStrictEqual([]);
    // Only the lead calls Devin in this process. The child runs the sidekick's tools, so the lead runs none.
    const chats = f.chats().map((entry) => entry.body);
    expect(chats.map((body) => body.chatModelUid)).toStrictEqual(["swe-2-high", "swe-2-high", "swe-2-high", "swe-2-high"]);
    expect(f.additions()).toBe(0);
    expect(chats[0].prompt as string).toMatch(/^Use the declared tools\.[\s\S]*\n\nFusion mode: you are the lead[\s\S]*`block: false`/);
    expect(((chats[0].tools ?? []) as JsonObject[]).map((tool) => tool.name).sort()).toStrictEqual(["devin_sidekick", "fixture_add"]);
    expect(JSON.stringify(chats[1].chatMessagePrompts).includes("sidekick report 1")).toBe(true);
    expect(JSON.stringify(chats[3].chatMessagePrompts).includes("sidekick report 2")).toBe(true);
    // One child per lead session, started with the lead's cwd and tools, the Fusion guard environment and this package path.
    expect(fake.spawned.length).toBe(1);
    const [{ command, args, options, child }] = fake.spawned;
    expect(command).toBe("fake-pi");
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect([args[0], value("--mode"), value("--model"), value("--thinking"), value("-e"), value("--tools")]).toStrictEqual(["fake-cli.js", "rpc", "devin/swe-2-medium", "medium", PACKAGE_ROOT, "fixture_add"]);
    expect(value("--session")).toBe(join(f.directory, "agent", "pi-devin", "sidekick", `${f.manager.getSessionId()}.jsonl`));
    expect(value("--append-system-prompt")).toMatch(/You are the sidekick/);
    expect([options.cwd, options.env?.[FUSION_CHILD_ENV]]).toStrictEqual([f.directory, "1"]);
    expect(child.commands.map((entry) => entry.type)).toStrictEqual(["prompt", "get_last_assistant_text", "prompt", "get_last_assistant_text"]);
    expect(child.commands.filter((entry) => entry.type === "prompt").map((entry) => entry.message)).toStrictEqual(["Add 1 and 2 with fixture_add.", "Report the earlier sum again."]);
    const handoff = session.messages.find((message) => message.role === "toolResult" && message.toolName === "devin_sidekick");
    expect(handoff && handoff.role === "toolResult").toBeTruthy(); if (!handoff || handoff.role !== "toolResult") throw new Error("unreachable");
    expect([(handoff.details as JsonObject).status, (handoff.details as JsonObject).toolCalls]).toStrictEqual(["completed", 1]);
    // Switching to a non-Fusion model turns the tool off, and session shutdown cleans up the child.
    await session.setModel(f.runtime.getModels("devin").find((model) => model.id === f.fusion.devin.fusion!.leadID)!);
    expect(session.getActiveToolNames()).toStrictEqual(["fixture_add"]);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(child.signalCode).toBe("SIGTERM");
  } finally { await f.dispose(); }
});

test("Pi-style Fusion: block:false, steer and user input while waiting move work to the background, the report reaches the lead once, and cancel stops the child task", { timeout: 30_000 }, async () => {
  const fake = fakeSidekick(() => {});
  const f = await fusionSession((_request, index) => {
    switch (index) {
      case 1: return streamResponse(callFrames("lead-1", "devin_sidekick", { message: "Long task.", block: false }));
      case 3: return streamResponse(callFrames("lead-3", "devin_sidekick", { message: "Also check the tests.", block: false }));
      case 6: return streamResponse(callFrames("lead-6", "devin_sidekick", { message: "Slow task." }));
      case 9: return streamResponse(callFrames("lead-9", "devin_sidekick", { message: "Cancel me." }));
      default: return streamResponse(finalFrames(`lead done ${index}`));
    }
  }, { launcher: fake.launcher });
  try {
    const { session } = f;
    await session.setModel(f.fusion);
    // block:false returns at once and the lead finishes. The child is still working.
    await session.prompt("Start the long task in the background.");
    expect(f.chats().length).toBe(2);
    const child = () => fake.spawned[0].child;
    expect(JSON.stringify(f.chats()[1].body.chatMessagePrompts)).toMatch(/started working in the background/);
    // A call during a run joins the same handoff as a steer, not a new prompt.
    await session.prompt("Add a follow-up instruction.");
    expect(child().commands.map((entry) => entry.type)).toStrictEqual(["prompt", "steer"]);
    expect(child().commands[1].message).toBe("Also check the tests.");
    expect(JSON.stringify(f.chats()[3].body.chatMessagePrompts)).toMatch(/Added instructions to the running sidekick task/);
    // When the report arrives, a followUp message wakes the lead exactly once.
    child().settle("background report done");
    await waitUntil(() => f.chats().length === 5 && !session.isStreaming, "background report wakes the lead");
    const woken = JSON.stringify(f.chats()[4].body.chatMessagePrompts);
    expect(woken).toMatch(/Sidekick report for background handoff [0-9a-f]{8}/);
    expect(woken.includes("background report done")).toBe(true);
    expect(session.messages.filter((message) => message.role === "custom" && message.customType === SIDEKICK_REPORT_MESSAGE).length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.chats().length).toBe(5);

    // User input while waiting moves the handoff to the background.
    const running = session.prompt("Run the slow task and wait.");
    await waitUntil(() => child().commands.filter((entry) => entry.type === "prompt").length === 2, "slow handoff started");
    await session.steer("I have another question.");
    await running;
    await waitUntil(() => !session.isStreaming, "lead finished after interruption");
    const interrupted = session.messages.filter((message) => message.role === "toolResult" && message.toolName === "devin_sidekick").at(-1);
    expect(interrupted && interrupted.role === "toolResult").toBeTruthy(); if (!interrupted || interrupted.role !== "toolResult") throw new Error("unreachable");
    expect((interrupted.details as JsonObject).status).toBe("background");
    const beforeReport = f.chats().length;
    child().settle("slow report done");
    await waitUntil(() => f.chats().length === beforeReport + 1 && !session.isStreaming, "interrupted report delivered");
    expect(JSON.stringify(f.chats().at(-1)!.body.chatMessagePrompts).includes("slow report done")).toBe(true);

    // Cancelling the lead sends abort to the waiting handoff, and the stopped report is not delivered.
    const cancelled = session.prompt("Run something and then cancel.");
    await waitUntil(() => child().commands.filter((entry) => entry.type === "prompt").length === 3, "cancel handoff started");
    await session.abort();
    await cancelled.catch(() => {});
    expect(child().commands.at(-1)!.type).toBe("abort");
    const afterAbort = f.chats().length;
    child().settle("", { aborted: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.chats().length).toBe(afterAbort);
    expect(session.messages.filter((message) => message.role === "custom" && message.customType === SIDEKICK_REPORT_MESSAGE).length).toBe(2);
    expect(fake.spawned.length).toBe(1);
    expect(f.errors).toStrictEqual([]);
  } finally { await f.dispose(); }
});

test("Pi-style Fusion: an oversized sidekick report reaches the lead bounded as a tool result, a failure and a background message, with the complete text saved", { timeout: 30_000 }, async () => {
  const reportLine = "보고서 줄 ✅ verified\n";
  const original = `HEAD-MARKER\n${reportLine.repeat(Math.ceil(SIDEKICK_REPORT_CHAR_LIMIT / reportLine.length) + 100)}TAIL-MARKER`;
  const boundedLength = SIDEKICK_REPORT_CHAR_LIMIT;
  let prompts = 0;
  const fake = fakeSidekick((command, child) => {
    if (command.type !== "prompt") return;
    prompts++;
    if (prompts === 1) setImmediate(() => child.settle(original));
    else if (prompts === 2) setImmediate(() => {
      // The child's last assistant message ends with an error, so the tool fails with the report attached.
      child.send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "boom" } });
      child.lastText = original;
      child.send({ type: "agent_settled", aborted: false });
    });
  });
  const f = await fusionSession((_request, index) => {
    switch (index) {
      case 1: return streamResponse(callFrames("lead-1", "devin_sidekick", { message: "Write a long report." }));
      case 3: return streamResponse(callFrames("lead-3", "devin_sidekick", { message: "Fail with a long report." }));
      case 5: return streamResponse(callFrames("lead-5", "devin_sidekick", { message: "Long background report.", block: false }));
      default: return streamResponse(finalFrames(`lead done ${index}`));
    }
  }, { launcher: fake.launcher });
  const savedReports: string[] = [];
  const resultText = (message: { content: unknown }) => (message.content as { text?: string }[]).map((block) => block.text ?? "").join("");
  try {
    const { session } = f;
    await session.setModel(f.fusion);
    const results = () => session.messages.filter((message) => message.role === "toolResult" && message.toolName === "devin_sidekick");

    await session.prompt("Get the long report.");
    const completed = results()[0];
    expect(completed && completed.role === "toolResult").toBeTruthy(); if (!completed || completed.role !== "toolResult") throw new Error("unreachable");
    const completedText = resultText(completed), fullReportPath = (completed.details as JsonObject).fullReportPath as string;
    savedReports.push(fullReportPath);
    expect(completed.isError).toBe(false);
    expect(completedText.startsWith("HEAD-MARKER") && !completedText.includes("TAIL-MARKER") && completedText.length <= boundedLength, `${completedText.length}`).toBeTruthy();
    expect(await readFile(fullReportPath, "utf8")).toBe(original);
    // The next lead request carries the bounded text, not the original.
    const leadSaw = JSON.stringify(f.chats()[1].body.chatMessagePrompts);
    expect(leadSaw.includes(`Full report: ${fullReportPath}`) && !leadSaw.includes("TAIL-MARKER")).toBeTruthy();

    await session.prompt("Get the failing report.");
    const failed = results()[1];
    expect(failed && failed.role === "toolResult").toBeTruthy(); if (!failed || failed.role !== "toolResult") throw new Error("unreachable");
    const failedText = resultText(failed);
    savedReports.push(/Full report: (\S+)\]$/.exec(failedText)?.[1] ?? "");
    expect(failed.isError).toBe(true);
    expect(failedText).toMatch(/^The sidekick task failed: boom\n\nHEAD-MARKER/);
    expect(!failedText.includes("TAIL-MARKER") && failedText.length <= boundedLength, `${failedText.length}`).toBeTruthy();

    expect(await readFile(savedReports[1], "utf8")).toBe(`The sidekick task failed: boom\n\n${original}`);

    await session.prompt("Start the background report.");
    const before = f.chats().length;
    fake.spawned[0].child.settle(original);
    await waitUntil(() => f.chats().length === before + 1 && !session.isStreaming, "background report wakes the lead");
    const report = session.messages.filter((message) => message.role === "custom" && message.customType === SIDEKICK_REPORT_MESSAGE).at(-1);
    expect(report && report.role === "custom" && typeof report.content === "string").toBeTruthy(); if (!report || report.role !== "custom" || typeof report.content !== "string") throw new Error("unreachable");
    savedReports.push((report.details as JsonObject).fullReportPath as string);
    expect(report.content.includes("HEAD-MARKER") && !report.content.includes("TAIL-MARKER") && report.content.length <= boundedLength, `${report.content.length}`).toBeTruthy();
    expect(await readFile(savedReports[2], "utf8")).toBe(`Sidekick report for background handoff ${String((report.details as JsonObject).handoffId).slice(0, 8)}:\n\n${original}`);
    expect(JSON.stringify(f.chats().at(-1)!.body.chatMessagePrompts).includes("TAIL-MARKER")).toBe(false);
    expect(f.errors).toStrictEqual([]);
  } finally {
    await f.dispose();
    for (const path of savedReports) if (path) await rm(dirname(path), { recursive: true, force: true });
  }
});

test("the sidekick child Pi registers no Fusion model, sidekick tool or /devin-fusion command", async () => {
  const fixture = await providerFixture();
  fixture.shutdown();
  const registered: string[] = [];
  const pi = { registerProvider: () => {}, registerTool: (tool: { name: string }) => { registered.push(`tool:${tool.name}`); },
    registerCommand: (name: string) => { registered.push(`command:${name}`); }, getActiveTools: () => [], setActiveTools: () => {}, on: () => () => {} };
  const extension = registerTestExtension(pi as never, { ...fixture.dependencies, isFusionChild: true }), { provider } = extension;
  try {
    await provider.refreshModels({ credential: { type: "oauth", access: providerCredential.sessionToken, refresh: "", expires: 0,
      devin: { version: 1, apiServerURL: providerCredential.apiServerURL, createdAt: providerCredential.createdAt } } as never,
      allowNetwork: true, force: true, signal: new AbortController().signal, publish: async (value) => { value.update?.(); return true; } });
    expect(registered).toStrictEqual([]);
    expect(provider.getModels().length > 0).toBeTruthy();
    expect(provider.getModels().some((model) => model.id === FUSION_MODEL_ID)).toBe(false);
    expect(extension.fusionChoices()).toBe(undefined);
    // Only extension selection arguments are passed so the child also gets tools from extensions loaded with `-e` in the lead CLI.
    expect(extensionArgs(["--mode", "rpc", "-e", "./ext", "--extension", "/abs/ext", "-e", "npm:@scope/pkg", "--no-extensions", "--no-mcp", "--model", "m", "-e"], "/work")).toStrictEqual(["-e", "/work/ext", "-e", "/abs/ext", "-e", "npm:@scope/pkg", "--no-extensions", "--no-mcp"]);
  } finally { extension.shutdown(); }
});

test("/devin-fusion: a lead/sidekick chosen by arguments is written to the global store and applied to the current Fusion model at once", async () => {
  const f = await fusionSession(() => streamResponse(finalFrames("unused")));
  try {
    const { session } = f;
    expect(f.runtime.getModels("devin").filter((model) => model.id === FUSION_MODEL_ID).length).toBe(1);
    await session.setModel(f.fusion);
    const choices = f.extension().fusionChoices()!;
    const leadID = f.fusion.devin.fusion!.leadID;
    expect(choices.leads.some((item) => item.id === leadID)).toBeTruthy();
    await session.prompt(`/devin-fusion ${leadID} swe-2-high`);
    expect(leadID).toBe("swe-2");
    const selected = { leadID, sidekickID: "swe-2-high" };
    expect(runSync(f.fusionSettings.read)).toStrictEqual(selected);
    // The current session model is replaced with a new object of the same ID, so the name and pair match immediately.
    const current = session.model as DevinModel;
    expect(current.id).toBe(FUSION_MODEL_ID);
    expect(current.devin.fusion).toStrictEqual(selected);
    expect(current.name).toBe("Devin Fusion · SWE-2 + SWE-2 High");
    expect(session.getActiveToolNames().includes("devin_sidekick")).toBe(true);
    // Pi's model and availability snapshots update even when the current model is not Fusion.
    await session.setModel(f.runtime.getModel("devin", leadID)!);
    await session.prompt(`/devin-fusion ${leadID} swe-2-max`);
    const snapshot = f.runtime.getAvailableSnapshot().find((model) => model.id === FUSION_MODEL_ID) as DevinModel | undefined;
    expect([snapshot?.devin.fusion?.sidekickID, f.runtime.getModel("devin", FUSION_MODEL_ID)?.name === "Devin Fusion · SWE-2 + SWE-2 Max"]).toStrictEqual(["swe-2-max", true]);
    await session.prompt(`/devin-fusion ${leadID} swe-2-high`);
    // Models not in the list and bad arguments leave the saved value unchanged. The command sends no model request.
    await session.prompt(`/devin-fusion ${leadID} not-a-model`);
    await session.prompt("/devin-fusion only-one-argument");
    expect(runSync(f.fusionSettings.read)).toStrictEqual(selected);
    expect(f.chats().length).toBe(0);
    expect(f.errors).toStrictEqual([]);
  } finally { await f.dispose(); }
});

test("Fusion global store: corrupt or malformed files read as defaults and are not overwritten; writes use schemaVersion 1", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-devin-fusion-settings-"));
  try {
    const path = fusionSettingsPath(join(directory, "agent"));
    expect(path).toBe(join(directory, "agent", "pi-devin", "fusion.json"));
    const store = fileFusionSettings(path);
    expect(runSync(store.read)).toBe(undefined);
    runSync(store.write({ leadID: "swe-2", sidekickID: "swe-2-high" }));
    expect(JSON.parse(await readFile(path, "utf8"))).toStrictEqual({ schemaVersion: 1, leadID: "swe-2", sidekickID: "swe-2-high" });
    expect(runSync(store.read)).toStrictEqual({ leadID: "swe-2", sidekickID: "swe-2-high" });
    // A file saved in the legacy format is read as is. effectiveFusion maps it to the new IDs.
    await writeFile(path, JSON.stringify({ schemaVersion: 1, leadID: "family:lead", sidekickID: "uid:side" }));
    expect(runSync(store.read)).toStrictEqual({ leadID: "family:lead", sidekickID: "uid:side" });
    for (const invalid of ["{broken", JSON.stringify({ schemaVersion: 2, leadID: "swe-2", sidekickID: "swe-2-high" }), JSON.stringify({ schemaVersion: 1, leadID: " ", sidekickID: "swe-2-high" }), JSON.stringify({ schemaVersion: 1, leadID: "swe-2", sidekickID: 7 })]) {
      await writeFile(path, invalid);
      expect(runSync(store.read)).toBe(undefined);
      expect(await readFile(path, "utf8")).toBe(invalid);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("/devin: a recommended filter changed by argument is saved globally and applied to the Pi model list at once without network", async () => {
  // The full fixture catalog has groups with and without a variant marked isRecommended.
  const catalog = JSON.parse(await readFile(new URL("./fixtures/model-catalog.json", import.meta.url), "utf8")) as JsonObject;
  const recommendedUIDs = new Set((catalog.clientModelConfigs as JsonObject[]).filter((config) => config.isRecommended === true).map((config) => config.modelUid as string));
  const f = await fusionSession(() => streamResponse(finalFrames("unused")), undefined, catalog);
  try {
    const { session } = f;
    const catalogRequests = () => f.fixture.requests.filter((entry) => entry.method === MODELS_METHOD).length;
    const allModels = f.runtime.getModels("devin"), allIDs = allModels.map((model) => model.id);
    const levelMaps = (models: readonly { id: string; thinkingLevelMap?: unknown }[]) => [...models].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map((model) => [model.id, model.thinkingLevelMap]);
    const expected = allModels.filter((model) => model.id === FUSION_MODEL_ID || Object.values(model.thinkingLevelMap ?? {}).some((uid) => typeof uid === "string" && recommendedUIDs.has(uid)));
    const hidden = allModels.find((model) => !expected.includes(model))!;
    expect(recommendedUIDs.size > 0 && hidden).toBeTruthy();
    const before = catalogRequests();
    await session.setModel(hidden);
    const leadsBefore = f.extension().fusionChoices()!.leads.length;
    await session.prompt(`/${DEVIN_COMMAND_NAME} recommended on`);
    expect(runSync(f.devinSettings.read)).toStrictEqual({ recommendedOnly: true, showUsageStatus: false });
    // Recommended groups stay groups with the default list's level mappings, so `/thinking` still picks the recommended UID.
    expect(levelMaps(f.runtime.getModels("devin"))).toStrictEqual(levelMaps(expected));
    expect(levelMaps(f.runtime.getAvailableSnapshot().filter((model) => model.provider === "devin"))).toStrictEqual(levelMaps(expected));
    // The hidden current model stays in use for this session, and Fusion candidates ignore the filter.
    expect(session.model?.id).toBe(hidden.id);
    expect(f.extension().fusionChoices()!.leads.length).toBe(leadsBefore);
    await session.prompt(`/${DEVIN_COMMAND_NAME} recommended off`);
    expect(f.runtime.getModels("devin").map((model) => model.id)).toStrictEqual(allIDs);
    await session.prompt(`/${DEVIN_COMMAND_NAME} status on`);
    expect(runSync(f.devinSettings.read)).toStrictEqual({ recommendedOnly: false, showUsageStatus: true });
    // Bad arguments leave the saved value unchanged. The command sends no catalog or model request.
    for (const invalid of ["bogus", "recommended maybe", "status on extra"]) await session.prompt(`/${DEVIN_COMMAND_NAME} ${invalid}`);
    expect(runSync(f.devinSettings.read)).toStrictEqual({ recommendedOnly: false, showUsageStatus: true });
    expect(catalogRequests()).toBe(before);
    expect(f.chats().length).toBe(0);
    expect(f.errors).toStrictEqual([]);
  } finally { await f.dispose(); }
});

test("usage: the status line and details come only from the last account status and session records, and this package's key is used in the TUI only", async () => {
  const f = await fusionSession(() => streamResponse(finalFrames("ok")));
  try {
    const { session } = f;
    await session.setModel(f.runtime.getModel("devin", f.fusion.devin.fusion!.leadID)!);
    await session.prompt("hello");
    const extension = f.extension(), requestsBefore = f.fixture.requests.length;
    const account = extension.accountUsage()!;
    expect({ ...account, fetchedAtMs: typeof account.fetchedAtMs }).toStrictEqual({ billingStrategy: "BILLING_STRATEGY_QUOTA", dailyRemainingPercent: 100,
      weeklyRemainingPercent: 100, dailyResetAtMs: undefined, weeklyResetAtMs: undefined, fetchedAtMs: "number" });
    const usage = sessionUsage(f.manager.getBranch());
    expect(usage).toStrictEqual({ requests: 1, input: 3, output: 2, cacheRead: 0, cacheWrite: 0 });
    // Bars show the remaining quota in the same 10-cell format as the pi-ollama-cloud status. The color depends on the remaining amount.
    expect(usageStatusText(account, usage)).toBe("devin day ▕██████████▏100% week ▕██████████▏100% · ↑3 ↓2");
    expect(usageStatusText(account, usage, (tone, text) => `[${tone}]${text}`)).toBe("devin [success]day ▕██████████▏100% [success]week ▕██████████▏100% · ↑3 ↓2");
    expect(usageStatusText(undefined, usage)).toBe("devin · ↑3 ↓2");
    // A confirmed free variant replaces the account bars with the tier label; paid and unknown costs keep the existing format.
    expect(usageStatusText(account, usage, undefined, "free")).toBe("devin · Free tier · ↑3 ↓2");
    expect(usageStatusText(account, usage, undefined, "paid")).toBe("devin day ▕██████████▏100% week ▕██████████▏100% · ↑3 ↓2");
    expect(usageStatusText(account, usage, undefined, "unknown")).toBe("devin day ▕██████████▏100% week ▕██████████▏100% · ↑3 ↓2");
    expect([progressBar(98), progressBar(0), progressBar(150), progressBar(12.5)]).toStrictEqual(["▕█████████░▏", "▕░░░░░░░░░░▏", "▕██████████▏", "▕█░░░░░░░░░▏"]);
    expect([remainingTone(20), remainingTone(40), remainingTone(41)]).toStrictEqual(["error", "warning", "success"]);
    const report = usageReport(account, usage, account.fetchedAtMs + 5 * 60_000).map((line) => line.text);
    expect(report[0]).toMatch(/^Account quota · fetched \d\d\/\d\d \d\d:\d\d \(5m ago\) · not live$/);
    expect(report.slice(1)).toStrictEqual(["  Daily  ▕██████████▏ 100% left · reset time unknown", "  Weekly ▕██████████▏ 100% left · reset time unknown",
      "This session · lead conversation (sidekick excluded)", "  1 request · input 3 · output 2 · cache read 0 · cache write 0"]);
    const tones = usageReport(account, usage, account.fetchedAtMs).map((line) => line.tone ?? null);
    expect(tones).toStrictEqual([null, "success", "success", null, null]);
    // The status line is written only in the TUI and only with the toggle on. Off clears only this package's key.
    const statuses: [string, string | undefined][] = [];
    const context = (mode: string, provider = "devin") => ({ mode, model: { provider }, ui: { theme: { fg: (tone: string, text: string) => `[${tone}]${text}` },
      setStatus: (key: string, text: string | undefined) => { statuses.push([key, text]); } }, sessionManager: f.manager }) as never;
    runSync(extension.usageStatus.update(context("tui")));
    runSync(f.devinSettings.write({ ...DEFAULT_PREFERENCES, showUsageStatus: true }));
    runSync(extension.usageStatus.update(context("tui")));
    runSync(extension.usageStatus.update(context("rpc")));
    expect(statuses).toStrictEqual([[USAGE_STATUS_KEY, undefined], [USAGE_STATUS_KEY, "devin [success]day ▕██████████▏100% [success]week ▕██████████▏100% · ↑3 ↓2"]]);
    // With the toggle on, another provider's model clears only this package's key.
    statuses.length = 0;
    runSync(extension.usageStatus.update(context("tui", "anthropic")));
    expect(statuses).toStrictEqual([[USAGE_STATUS_KEY, undefined]]);
    // At message_end Pi has not stored the response yet, so it is counted once; a stored response is not counted twice.
    const pending = { role: "assistant", provider: "devin", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 } };
    const storedMessage = f.manager.getBranch().flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [])[0];
    statuses.length = 0;
    runSync(extension.usageStatus.update(context("tui"), pending));
    runSync(extension.usageStatus.update(context("tui"), storedMessage));
    expect(statuses.map(([, text]) => text?.replace(/^.* · /, ""))).toStrictEqual(["↑13 ↓22", "↑3 ↓2"]);
    expect(f.fixture.requests.length).toBe(requestsBefore);
    // Display strings contain no tokens or account identifiers.
    expect([...report, ...statuses.map(([, text]) => text ?? "")].some((text) => text.includes(providerCredential.sessionToken) || text.includes("offline-user-id"))).toBe(false);
    // Accounts not billed by quota show no credits. Abbreviations and relative times follow the Pi display rules.
    expect(usageReport({ billingStrategy: "BILLING_STRATEGY_CREDITS", fetchedAtMs: 0 }, usage, 0)[1].text).toMatch(/Not a quota-billed account \(BILLING_STRATEGY_CREDITS\)/);
    expect([formatTokens(999), formatTokens(1234), formatTokens(12_345), formatTokens(1_234_567)]).toStrictEqual(["999", "1.2k", "12k", "1.2M"]);
    expect([relativeTime(0, 20_000), relativeTime(20_000, 0), relativeTime(90 * 60_000, 0), relativeTime(3 * 86_400_000, 0), relativeTime(0, 2 * 60_000)]).toStrictEqual(["just now", "soon", "in 1h 30m", "in 3d", "2m ago"]);
    expect(usageReport(account, usage, account.fetchedAtMs + 10_000)[0].text).toMatch(/fetched .+ \(just now\)/);
    expect(f.errors).toStrictEqual([]);
  } finally { await f.dispose(); }
});

test("usage: the status line follows the selected model and shows only for Devin models, while /devin reports usage with any model", async () => {
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
  const pi = { registerProvider: () => {}, registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {},
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(name, handler); return () => {}; },
    registerCommand: (name: string, definition: never) => { commands.set(name, definition); } };
  const extension = registerTestExtension(pi as never, { devinSettings: memoryDisplaySettings({ showUsageStatus: true }) });
  const statuses: (string | undefined)[] = [];
  const context = (provider: string) => ({ mode: "tui", model: { provider, id: "selected" }, sessionManager: { getBranch: () => [] },
    ui: { theme: plainTheme, setStatus: (key: string, text: string | undefined) => { if (key === USAGE_STATUS_KEY) statuses.push(text); } } });
  const selectModel = (provider: string) => handlers.get("model_select")!({ type: "model_select", model: { provider, id: "selected" } }, context(provider));
  try {
    selectModel("devin");
    selectModel("anthropic");
    // A turn of another provider's model keeps it hidden.
    handlers.get("turn_end")!({ type: "turn_end" }, context("anthropic"));
    selectModel("devin");
    expect(statuses).toStrictEqual(["devin · ↑0 ↓0", undefined, undefined, "devin · ↑0 ↓0"]);
    let notice = "";
    await commands.get(DEVIN_COMMAND_NAME)!.handler("", { mode: "rpc", model: { provider: "anthropic", id: "selected" }, sessionManager: { getBranch: () => [] },
      ui: { notify: (message: string) => { notice = message; } } } as never);
    expect(notice.split("\n")[0]).toBe("Account quota · not received yet");
  } finally { extension.shutdown(); }
});

test("usage: a confirmed free variant hides quota bars, while thinking changes and Fusion do not", async () => {
  const catalog = structuredClone(providerCatalog);
  for (const config of catalog.clientModelConfigs as JsonObject[]) {
    if (config.modelUid === "swe-2-medium") config.modelCostTier = "MODEL_COST_TIER_FREE";
    if (config.modelUid === "swe-2-high") config.modelCostTier = "MODEL_COST_TIER_HIGH";
  }
  const fixture = await providerFixture({ catalog });
  fixture.shutdown();
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const pi = { registerProvider: () => {}, registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {},
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(name, handler); return () => {}; },
    registerCommand: () => {} };
  const usageStore = memoryUsageStore();
  const extension = registerTestExtension(pi as never, { ...fixture.dependencies, accountUsage: usageStore,
    devinSettings: memoryDisplaySettings({ showUsageStatus: true }) });
  const statuses: (string | undefined)[] = [];
  const refresh = (credential: unknown) => extension.provider.refreshModels({ credential: credential as never, allowNetwork: credential !== undefined, force: true,
    signal: new AbortController().signal, publish: async (value) => { value.update?.(); return true; } });
  try {
    // A catalog refresh redraws a bound session: the label does not wait for inference or another model selection.
    const earlyModel = { provider: "devin", api: "devin-connect", id: "swe-2" } as DevinModel;
    runSync(extension.usageStatus.bind({ mode: "tui", model: earlyModel, thinkingLevel: "medium",
      sessionManager: { getBranch: () => [] }, ui: { theme: plainTheme, setStatus: (key: string, text: string | undefined) => {
        if (key === USAGE_STATUS_KEY) statuses.push(text);
      } } } as never));
    await refresh(providerHostCredential);
    expect(statuses.at(-1)).toBe("devin · Free tier · ↑0 ↓0");
    const model = extension.models().find((entry) => entry.id === "swe-2")!;
    const fusion = extension.models().find((entry) => entry.id === FUSION_MODEL_ID)!;
    runSync(usageStore.write(model.devin.scope, { billingStrategy: "BILLING_STRATEGY_QUOTA", dailyRemainingPercent: 73, weeklyRemainingPercent: 91, fetchedAtMs: 1 }));
    const context = (selected: DevinModel, thinkingLevel: "off" | "medium" | "high") => ({ mode: "tui", model: selected, thinkingLevel,
      sessionManager: { getBranch: () => [] }, ui: { theme: plainTheme, setStatus: (key: string, text: string | undefined) => {
        if (key === USAGE_STATUS_KEY) statuses.push(text);
      } } });
    const select = (selected: DevinModel, thinkingLevel: "medium" | "high") => handlers.get("model_select")!({ type: "model_select", model: selected }, context(selected, thinkingLevel));
    const thinking = (selected: DevinModel, thinkingLevel: "off" | "medium" | "high") => handlers.get("thinking_level_select")!({ type: "thinking_level_select", level: thinkingLevel }, context(selected, thinkingLevel));

    select(model, "medium");
    expect(statuses.at(-1)).toBe("devin · Free tier · ↑0 ↓0");
    thinking(model, "high");
    expect(statuses.at(-1)).toBe("devin day ▕███████░░░▏73% week ▕█████████░▏91% · ↑0 ↓0");
    thinking(model, "medium");
    expect(statuses.at(-1)).toBe("devin · Free tier · ↑0 ↓0");
    // A stale "off" reaches inference as no reasoning option and resolves to the clamped level, so the label must too.
    thinking(model, "off");
    expect(statuses.at(-1)).toBe("devin · Free tier · ↑0 ↓0");
    // A Pi virtual model may reuse the provider and a catalog ID but routes elsewhere, so it never gets the label.
    const virtual = { provider: "devin", api: "pi-virtual", id: "swe-2-medium" } as unknown as DevinModel;
    select(virtual, "medium");
    expect(statuses.at(-1)).toBe("devin day ▕███████░░░▏73% week ▕█████████░▏91% · ↑0 ↓0");
    // Fusion never gets one overall label: its lead and sidekick can resolve to different variants.
    select(fusion, "medium");
    expect(statuses.at(-1)).toBe("devin day ▕███████░░░▏73% week ▕█████████░▏91% · ↑0 ↓0");
    // Logout clears the accepted catalog; the same stale model then falls back to the ordinary token-only line.
    await refresh(undefined);
    thinking(model, "medium");
    expect(statuses.at(-1)).toBe("devin · ↑0 ↓0");
    expect(fixture.requests.filter((entry) => entry.method === CHAT_METHOD)).toStrictEqual([]);
  } finally { extension.shutdown(); }
});

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
const KEYS = { up: "\x1b[A", down: "\x1b[B", tab: "\t", enter: "\r", escape: "\x1b", backspace: "\x7f", space: " " };

test("Fusion picker: switch between two columns with tab, choose with search, recommended and current marks, and save both with Enter", () => {
  const choices = {
    leads: [{ id: "family:a", name: "Alpha" }, { id: "family:b", name: "Beta", recommended: true as const }, { id: "family:c", name: "Gamma" }],
    sidekicks: [{ id: "uid:x-medium", name: "X Medium", groupName: "X", level: "medium" as const },
      { id: "uid:x-high", name: "X High", groupName: "X", level: "high" as const, recommended: true as const }],
  };
  const results: unknown[] = [];
  let renders = 0;
  const picker = (current = { leadID: "family:c", sidekickID: "uid:x-medium" }) => new FusionPicker({ choices, current, theme: plainTheme,
    requestRender: () => { renders++; }, done: (value) => { results.push(value); } });
  const first = picker();
  const screen = first.render(80);
  expect(screen[1]).toBe("Current: Gamma + X Medium");
  expect(screen.every((line) => visibleWidth(line) <= 80)).toBeTruthy();
  // Recommended items come first and the cursor (›) sits on the current choice (●).
  expect(screen[3]).toMatch(/^▸ LEAD 3\/3 \(type to search\)\s+│ {3}SIDEKICK 2\/2\s*$/);
  const rows = screen.slice(4, 7).map((line) => line.split(" │ ")[0].trimEnd());
  expect(rows).toStrictEqual(["  ★ Beta", "    Alpha", "›●  Gamma"]);
  first.handleInput(KEYS.down); // Wraps from the last item to the first.
  first.handleInput(KEYS.tab);
  first.handleInput(KEYS.up);
  expect(first.render(80).at(-2)).toBe("Selected: Beta + X High");
  first.handleInput(KEYS.enter);
  expect(results).toStrictEqual([{ leadID: "family:b", sidekickID: "uid:x-high" }]);
  expect(renders >= 3).toBeTruthy();
  // Search: if the selection disappears it moves to the first match, and esc first clears only the search.
  const search = picker();
  for (const key of "alp") search.handleInput(key);
  expect(search.render(80)[3]).toMatch(/LEAD 1\/3 search: alp/);
  search.handleInput(KEYS.escape);
  expect(results.length).toBe(1);
  for (const key of "zzz") search.handleInput(key);
  search.handleInput(KEYS.enter);
  expect(results.length).toBe(1);
  expect(search.render(80).at(-1)!).toMatch(/Pick a model in the lead column/);
  expect(search.render(80)[4]).toMatch(/no matching models/);
  for (let index = 0; index < 3; index++) search.handleInput(KEYS.backspace);
  search.handleInput(KEYS.escape);
  expect(results.at(-1)).toStrictEqual(undefined);
  expect(results.length).toBe(2);
  // A narrow screen draws only the focused column within the width, and says so when no pair is saved.
  const narrow = new FusionPicker({ choices, current: undefined, theme: plainTheme, requestRender: () => {}, done: () => {} }).render(40);
  expect(narrow.every((line) => visibleWidth(line) <= 40)).toBeTruthy();
  expect(narrow[1]).toBe("Current: no saved pair");
  expect(narrow[3]).toMatch(/^\[LEAD\] SIDEKICK$/);
});

test("/devin screen: shows usage details and toggles, saves on every toggle and reverts on failure", async () => {
  const changes: unknown[] = [];
  let isFailing = false, closed = 0;
  const panel = new DevinPanel({ theme: plainTheme, report: () => [{ text: "Account quota · not received yet", isHeading: true }],
    preferences: { recommendedOnly: false, showUsageStatus: false },
    onChange: (next) => Effect.suspend(() => isFailing ? failWith("disk full") : Effect.sync(() => { changes.push(next); })),
    requestRender: () => {}, done: () => { closed++; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  expect(panel.render(70).includes("Account quota · not received yet")).toBeTruthy();
  panel.handleInput(KEYS.space); await settle();
  panel.handleInput(KEYS.down); panel.handleInput(KEYS.enter); await settle();
  expect(changes).toStrictEqual([{ recommendedOnly: true, showUsageStatus: false }, { recommendedOnly: true, showUsageStatus: true }]);
  expect(panel.render(70).some((line) => line.startsWith("› [x] Usage in status line"))).toBeTruthy();
  isFailing = true;
  panel.handleInput(KEYS.space); await settle();
  const screen = panel.render(70);
  expect(screen.some((line) => line.startsWith("› [x] Usage in status line"))).toBeTruthy();
  expect(screen.at(-1)!).toMatch(/Could not save: disk full/);
  expect(screen.every((line) => visibleWidth(line) <= 70)).toBeTruthy();
  panel.handleInput(KEYS.escape);
  expect(closed).toBe(1);
});

test("shared quota file: the newer record wins, another scope is not read, and malformed files read as nothing and are not repaired", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-devin-account-usage-"));
  const path = accountUsagePath(join(directory, "agent")), store = fileUsageStore(path);
  const scope = "a".repeat(64), other = "b".repeat(64);
  const usage = { billingStrategy: "BILLING_STRATEGY_QUOTA", dailyRemainingPercent: 80, weeklyRemainingPercent: 90, fetchedAtMs: 2000 };
  try {
    expect(path).toBe(join(directory, "agent", "pi-devin", "account-usage.json"));
    expect(runSync(store.read(scope))).toBe(undefined);
    runSync(store.write(scope, usage));
    runSync(store.write(scope, { dailyRemainingPercent: 99, fetchedAtMs: 1000 })); // An older check from another process is ignored.
    expect(runSync(store.read(scope))).toStrictEqual(usage);
    expect(runSync(store.read(other))).toBe(undefined);
    expect(JSON.parse(await readFile(path, "utf8"))).toStrictEqual({ schemaVersion: 1, scope, usage });
    // After a sign-in the new session's record replaces the old one even if its clock is older.
    runSync(store.write(other, { fetchedAtMs: 500 }));
    expect([runSync(store.read(scope)), runSync(store.read(other))]).toStrictEqual([undefined, { fetchedAtMs: 500 }]);
    for (const bytes of ["{", JSON.stringify({ schemaVersion: 2, scope, usage }), JSON.stringify({ schemaVersion: 1, scope: "short", usage }),
      JSON.stringify({ schemaVersion: 1, scope, usage: { ...usage, dailyRemainingPercent: "80" } }), JSON.stringify({ schemaVersion: 1, scope, usage: { ...usage, fetchedAtMs: -1 } })]) {
      await writeFile(path, bytes);
      expect(runSync(store.read(scope))).toBe(undefined);
      expect(await readFile(path, "utf8")).toBe(bytes);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("/devin global store: corrupt or malformed files read as defaults and are not overwritten; writes use schemaVersion 1", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-devin-settings-"));
  try {
    const path = devinSettingsPath(join(directory, "agent"));
    expect(path).toBe(join(directory, "agent", "pi-devin", "settings.json"));
    const store = fileDisplaySettings(path);
    expect(runSync(store.read)).toStrictEqual(DEFAULT_PREFERENCES);
    runSync(store.write({ recommendedOnly: true, showUsageStatus: false }));
    expect(JSON.parse(await readFile(path, "utf8"))).toStrictEqual({ schemaVersion: 1, recommendedOnly: true, showUsageStatus: false });
    expect(runSync(fileDisplaySettings(path).read)).toStrictEqual({ recommendedOnly: true, showUsageStatus: false });
    for (const invalid of ["{broken", JSON.stringify({ schemaVersion: 2, recommendedOnly: true, showUsageStatus: true }), JSON.stringify({ schemaVersion: 1, recommendedOnly: "yes", showUsageStatus: true })]) {
      await writeFile(path, invalid);
      expect(runSync(store.read)).toStrictEqual(DEFAULT_PREFERENCES);
      expect(await readFile(path, "utf8")).toBe(invalid);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("/devin: when the list refresh fails after saving, the saved value stays and only a warning is shown", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
  const settings = memoryDisplaySettings();
  // The catalog reads the Fusion selection once for each list it builds, so these reads count rebuilds.
  const fusion = memoryFusionSettings();
  let listBuilds = 0;
  const fusionSettings = { ...fusion, read: Effect.suspend(() => { listBuilds++; return fusion.read; }) };
  const fixture = await providerFixture();
  fixture.shutdown();
  const pi = { registerProvider: () => {}, registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {}, on: () => () => {},
    registerCommand: (name: string, definition: never) => { commands.set(name, definition); } };
  const extension = registerTestExtension(pi as never, { ...fixture.dependencies, devinSettings: settings, fusionSettings });
  try {
    await extension.provider.refreshModels({ credential: { type: "oauth", access: providerCredential.sessionToken, refresh: "", expires: 0,
      devin: { version: 1, apiServerURL: providerCredential.apiServerURL, createdAt: providerCredential.createdAt } } as never,
      allowNetwork: true, force: true, signal: new AbortController().signal, publish: async (value) => { value.update?.(); return true; } });
    const listed = extension.models(), buildsBefore = listBuilds;
    const notes: [string, string][] = [];
    const ctx = { mode: "rpc", hasUI: true, model: undefined, sessionManager: { getBranch: () => [] },
      ui: { notify: (message: string, type: string) => { notes.push([type, message]); } },
      modelRegistry: { refresh: async () => { throw new Error("registry busy"); } } } as never;
    await commands.get(DEVIN_COMMAND_NAME)!.handler("recommended on", ctx);
    expect(runSync(settings.read)).toStrictEqual({ recommendedOnly: true, showUsageStatus: false });
    // The provider's list was rebuilt from the current catalog before Pi's refresh failed.
    expect(listBuilds - buildsBefore).toBe(1);
    expect(extension.models()).not.toBe(listed);
    expect(notes.map(([type]) => type)).toStrictEqual(["warning", "info"]);
    expect(notes[0][1]).toMatch(/Settings were saved, but the model list could not be rebuilt: registry busy/);
  } finally { extension.shutdown(); }
});
