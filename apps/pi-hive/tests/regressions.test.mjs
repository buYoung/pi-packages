import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  createEditTool,
  createEventBus,
  createReadTool,
  initTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "../src/boost-evidence.ts";
import { boost } from "../src/boost.ts";
import register from "../src/index.ts";
import { preferences, saveSelection } from "../src/models/preferences.ts";
import { rememberWorkerContext, workerContext } from "../src/runtime/context.ts";
import { builtin, diagnoseMaskedMutation } from "../src/runtime/masking.ts";
import { Worker } from "../src/runtime/model.ts";
import { covers, readPage } from "../src/runtime/read-evidence.ts";
import { SessionHistory } from "../src/runtime/session-history.ts";
import { hostTools } from "../src/runtime/tools.ts";
import { parse, stateRoot } from "../src/runtime/values.ts";
import { linkedWorktree } from "../src/runtime/workspace.ts";
import { Board, isCoordinatorDone, killWorkers, makeMember, pending, post, readBoard } from "../src/swarm/board.ts";
import { History } from "../src/swarm/history.ts";
import { assignFiles, ownsFile } from "../src/swarm/ownership.ts";
import { newSwarm, resumeAddressed, restore, Swarm } from "../src/swarm/runtime.ts";
import { showBoard } from "../src/swarm/view.ts";
import { createSwarmWidget } from "../src/swarm/widget.ts";
import { Evidence } from "../src/teamwork/evidence.ts";
import { Team } from "../src/teamwork/team.ts";
import { teamwork } from "../src/teamwork/workflow.ts";
import { createViewerController } from "../src/viewer/overlay.ts";
import { LiveRunRegistry } from "../src/viewer/registry.ts";
import { renderRunScreen } from "../src/viewer/screen.ts";
import { createLiveRunWidget, createRunToolRenderers } from "../src/viewer/widget.ts";

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-hive-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function isolatedProject(t) {
  const cwd = project(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  return cwd;
}

function fixture(cwd) {
  const model = fauxProvider({ tokensPerSecond: 1000000 });
  const host = {
    cwd,
    model: model.getModel(),
    modelRegistry: { streamSimple: model.provider.streamSimple },
    sessionManager: SessionManager.inMemory(cwd),
    isProjectTrusted: () => true,
    isIdle: () => true,
    getSystemPrompt: () => "Local fixture",
    getSystemPromptOptions: () => ({ skills: [] }),
    tools: [createReadTool(cwd)],
  };
  return { host, model };
}

function board(cwd) {
  const state = { members: [], channels: [{ name: "main", archived: false }], posts: [], completed: false };
  const add = (name, owner) => makeMember(state, name, owner, "local", "test", "task", cwd, []);
  return { state, coordinator: add("coordinator", ""), worker: add("writer", "coordinator") };
}

function messageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function workerHeader(context) {
  const firstUser = context.messages.find((m) => m.role === "user");
  return `${context.systemPrompt ?? ""}\n${messageText(firstUser)}`;
}

function workerRole(context) {
  const match = workerHeader(context).match(/Worker role: ([^.\n]+)\./);
  assert.ok(match, "Expected Worker role header in systemPrompt or first user message");
  return match[1];
}

test("Boost rejects denied writes, unrelated reads and stale verification", async (t) => {
  const cwd = project(t);
  const proof = new BoostEvidence(cwd);
  const [write] = proof.observe([
    {
      name: "write",
      run: async ({ path, denied }) => {
        if (denied) throw new Error("denied");
        writeFileSync(join(cwd, path), "new");
      },
    },
  ]);
  const [read] = proof.observe([{ name: "read", run: async () => "text" }], true);
  await assert.rejects(write.run({ path: "target", denied: true }), /denied/);
  await read.run({ path: "other" });
  assert.ok(proof.objection(true));
  await write.run({ path: "target" });
  assert.ok(proof.objection(true));
  await read.run({ path: "target" });
  assert.equal(proof.objection(true), undefined);
  writeFileSync(join(cwd, "target"), "changed again");
  assert.ok(proof.objection(true));
});

test("Boost requires gap-free reads, not just a read of the changed path", async (t) => {
  const cwd = project(t);
  const path = "review.txt";
  writeFileSync(join(cwd, path), "heading\nunchanged\npending\n");
  const tools = [createEditTool(cwd), createReadTool(cwd)];
  const host = {
    cwd,
    tools,
    executeTool: async (name, args, { signal }) => ({
      result: await tools.find((tool) => tool.name === name).execute("test", args, signal),
    }),
  };
  const proof = new BoostEvidence(cwd);
  const signal = new AbortController().signal;
  const [edit] = proof.observe(hostTools(host, "write"));
  await edit.run({ path, edits: [{ oldText: "pending", newText: "ready" }] }, signal);
  const [read] = proof.observe(hostTools(host, "read"), true);
  await read.run({ path, limit: 1 }, signal);
  assert.ok(proof.objection(true));
  await read.run({ path, offset: 3 }, signal);
  assert.ok(proof.objection(true));
  await read.run({ path, offset: 2, limit: 1 }, signal);
  assert.equal(proof.objection(true), undefined);
  const [again] = proof.observe(hostTools(host, "read"), true);
  await again.run({ path, limit: 2 }, signal);
  await again.run({ path, offset: 2, limit: 3 }, signal);
  assert.equal(proof.objection(true), undefined);
});

test("An investigation cannot combine pages from different versions of a source", async (t) => {
  const cwd = project(t);
  const file = join(cwd, "values");
  writeFileSync(file, "10\n20");
  const proof = new BoostEvidence(cwd);
  const tool = createReadTool(cwd);
  const action = { name: "read", run: async (args) => (await tool.execute("read", args)).content[0].text };
  await proof.observe([action])[0].run({ path: "values" });
  const [verify] = proof.observe([action], true);
  await verify.run({ path: "values", limit: 1 });
  writeFileSync(file, "100\n20");
  await verify.run({ path: "values", offset: 2 });
  assert.match(proof.objection(false), /source changed/);
});

test("Boost attributes the first edit separately from an improvement pass that only reads", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const path = "output";
  const run = join(cwd, "run");
  host.tools.push({ name: "write", parameters: { type: "object", properties: {} } });
  host.executeTool = async (name, args) => {
    if (name === "write") writeFileSync(args.path, args.content);
    return { result: { content: [{ type: "text", text: readFileSync(args.path, "utf8") }] } };
  };
  const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  model.setResponses([
    call("write", { path, content: "done" }),
    fauxAssistantMessage("I wrote the file."),
    call("read", { path }),
    fauxAssistantMessage("I made no further edits."),
    fauxAssistantMessage("Check the file."),
    call("read", { path }),
    fauxAssistantMessage('{"complete":true,"summary":"checked"}'),
  ]);
  const report = await boost(host, "Write output", "DeepCoder", run, new AbortController().signal, () => {});
  assert.match(report, /Verification: checked/);
  const { rounds } = JSON.parse(readFileSync(join(run, "run.json"), "utf8"));
  assert.deepEqual(
    rounds.map(({ role, tools, writes }) => [role, tools, writes]),
    [
      ["WorkerL0", ["write"], [path]],
      ["ImprovementWorker", ["read"], []],
    ],
  );
});

test("A failed worker check still blocks a positive verifier verdict", async (t) => {
  const cwd = project(t);
  const { host, model } = fixture(cwd);
  const tools = [
    ...host.tools,
    { name: "write", parameters: { type: "object", properties: {} } },
    { name: "bash", parameters: { type: "object", properties: {} } },
  ];
  const executeTool = async (name, args) => {
    if (name === "write") writeFileSync(args.path, args.content);
    return {
      isError: name === "bash",
      result: { content: [{ type: "text", text: name === "bash" ? "failure" : "result" }] },
    };
  };
  const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  model.setResponses([
    call("write", { path: "output", content: "result" }),
    call("bash", { command: "check" }),
    fauxAssistantMessage("Attempt"),
    fauxAssistantMessage("Improved"),
    fauxAssistantMessage("Verify"),
    call("read", { path: "output" }),
    fauxAssistantMessage('{"complete":true,"summary":"checked"}'),
  ]);
  const result = await boost(
    { ...host, tools, executeTool },
    "Run the required check",
    "DeepCoder",
    join(cwd, "run"),
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    { checks: ["check"] },
  );
  assert.match(result, /^BLOCKED: A verification command/);
});

test("Claude Bridge workers keep their tools on the initial request and the tool result", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const seen = [];
  const reply = (context, options) => {
    seen.push([options.cacheRetention, context.messages.at(-1).role]);
    return seen.length === 1
      ? fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage("Checked");
  };
  model.setResponses([reply, reply]);
  const worker = new Worker({
    host,
    model: { ...host.model, provider: "claude-bridge" },
    directory: cwd,
    role: "reader",
    instructions: "Check",
  });
  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "actual" };
  await worker.ask("Inspect", [read], new AbortController().signal);
  assert.deepEqual(seen, [
    [undefined, "user"],
    [undefined, "toolResult"],
  ]);
});

test("Worker conversations keep prompt caching", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const seen = [];
  const reply = (_, options) => {
    seen.push([options.cacheRetention, options.disableContinuation]);
    return seen.length === 1
      ? fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage("Done");
  };
  model.setResponses([reply, reply]);
  const worker = new Worker({ host, model: host.model, directory: cwd, role: "reader", instructions: "Check" });
  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "actual" };
  await worker.ask("Inspect", [read], new AbortController().signal);
  assert.deepEqual(seen, [
    [undefined, undefined],
    [undefined, undefined],
  ]);
});

test("A worker announces the cwd its conversation runs in under its own session ID", (t) => {
  const cwd = isolatedProject(t);
  const clone = mkdtempSync(join(tmpdir(), "hive-clone-"));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  const { host } = fixture(cwd);
  const events = createEventBus();
  const announced = [];
  events.on("claude-bridge:session-cwd", (data) => announced.push(data));
  const worker = new Worker({ host, events, cwd: clone, model: host.model, directory: cwd, role: "reader", instructions: "Check" });
  assert.deepEqual(announced, [{ sessionId: worker.id, cwd: clone }]);
});

test("Workers on other providers keep prompt caching across their calls", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const seen = [];
  const reply = (_context, options) => {
    seen.push([options.cacheRetention, options.sessionId]);
    return seen.length === 1
      ? fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage("Checked");
  };
  model.setResponses([reply, reply]);
  const worker = new Worker({
    host,
    model: { ...host.model, provider: "openai-codex" },
    directory: cwd,
    role: "reader",
    instructions: "Check",
  });
  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "actual" };
  await worker.ask("Inspect", [read], new AbortController().signal);
  assert.deepEqual(seen, [
    [undefined, worker.id],
    [undefined, worker.id],
  ]);
});

test("Workers use the selected model's thinking level instead of copying the parent level", async (t) => {
  const cwd = project(t);
  const { host, model } = fixture(cwd);
  host.thinkingLevel = "low";
  const child = { ...host.model, id: "child", reasoning: true };
  const modelLevels = { [`${child.provider}/${child.id}`]: "high" };
  const seen = [];
  const reply = (_, options) => {
    seen.push(options.reasoning);
    return fauxAssistantMessage("Done");
  };
  model.setResponses([reply, reply, reply]);
  for (const [scoped, role] of [[undefined, undefined], ["medium", undefined], ["medium", "off"]]) {
    host.scopedModels = [{ model: child, thinkingLevel: scoped }];
    const worker = new Worker({
      host,
      model: child,
      modelLevels,
      thinkingLevel: role,
      role: "tester",
      instructions: "Test",
      directory: cwd,
    });
    await worker.ask("Check", [], new AbortController().signal);
  }
  assert.deepEqual(seen, ["high", "medium", undefined]);
  assert.equal(host.thinkingLevel, "low");
});

test("Boost counts a masked write as denied even if another file passed verification", async (t) => {
  const cwd = project(t);
  const proof = new BoostEvidence(cwd);
  const model = fauxProvider({ tokensPerSecond: 100000 });
  const host = {
    cwd,
    sessionManager: SessionManager.inMemory(cwd),
    getSystemPrompt: () => "Test fixture",
    modelRegistry: { streamSimple: model.provider.streamSimple },
    tools: [{ name: "write", description: "Write", parameters: { type: "object", properties: {} } }],
    executeTool: async (_, args) => {
      writeFileSync(args.path, args.content);
      return { result: { content: [] } };
    },
  };
  const worker = new Worker({ host, model: model.getModel(), role: "writer", instructions: "Test", directory: cwd });
  const write = (path, content) =>
    fauxAssistantMessage([fauxToolCall("write", { path, content })], { stopReason: "toolUse" });
  model.setResponses([
    write("ok", "ok"),
    write("refused", "PASSWORD=syntheticFixture693"),
    fauxAssistantMessage("Done"),
  ]);
  const signal = new AbortController().signal;
  await worker.ask("Write both files", proof.observe(hostTools(host, "write")), signal);
  assert.ok(existsSync(join(cwd, "ok")));
  assert.ok(!existsSync(join(cwd, "refused")));
  const [read] = proof.observe([{ name: "read", run: async () => "ok" }], true);
  await read.run({ path: "ok" }, signal);
  assert.match(proof.objection(true), /denied/);
});

test("Document review accepts a single fenced map with commentary and runs the stages itself", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const run = project(t);
  writeFileSync(join(cwd, "policy.md"), "Only three keys.\nA fourth key is allowed.\n");
  host.executeTool = async (_, args) => ({ result: await host.tools[0].execute("read", args) });
  const reads = [];
  const dispatch = [];
  let stages;
  const response = (context) => {
    const role = workerRole(context);
    const last = context.messages.at(-1);
    if (context.tools.some((tool) => tool.name === "invoke_subagent")) dispatch.push(role);
    if (role === "teamwork") return fauxAssistantMessage('{"route":"document"}');
    if (["teamwork_group", "teamwork_synthesizer", "teamwork_document"].includes(role))
      return fauxAssistantMessage("Lines 1 and 2 conflict.");
    if (last.role === "user") {
      if (role === "teamwork_document_victory_auditor") {
        const content = typeof last.content === "string" ? last.content : last.content[0].text;
        stages = JSON.parse(content.split("Candidate:\n")[1].split("\n")[0]).stages;
      }
      reads.push(role);
      return fauxAssistantMessage([fauxToolCall("read", { path: "policy.md" })], { stopReason: "toolUse" });
    }
    if (role === "teamwork_dependency") return fauxAssistantMessage('{"status":"READY","evidence":"policy.md"}');
    if (role === "teamwork_ingestor")
      return fauxAssistantMessage('```json\n{"segments":["policy.md entirety"],"missing":""}\n```\n\nBoth lines read.');
    if (role === "teamwork_document_victory_auditor")
      return fauxAssistantMessage('{"pass":true,"evidence":"Both lines checked."}');
    return fauxAssistantMessage("Three versus four keys.");
  };
  model.setResponses(Array(20).fill(response));
  const result = await teamwork(host, "[skip-interview] Review policy.md", run, new AbortController().signal, () => {});
  assert.match(result, /Verified: Both lines checked/);
  assert.deepEqual(dispatch, []);
  assert.equal(reads.filter((name) => name === "teamwork_worker").length, 2);
  const roster = JSON.parse(readFileSync(join(run, "roster.json"), "utf8"));
  const readers = roster.filter((m) => m.role === "armed_worker@document_review").map((m) => m.id);
  assert.deepEqual(stages.ranges[0].confirmedReaders, readers);
  assert.equal(stages.ranges[0].last, 2);
  assert.deepEqual(stages.recheckedByLead, []);
});

test("A no-shell Teamwork request withholds bash from delegated workers and the final auditor", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  host.tools.push(...["write", "bash"].map((name) => ({ name, parameters: { type: "object", properties: {} } })));
  host.executeTool = async (name, args) => {
    if (name === "write") writeFileSync(args.path, args.content);
    else assert.equal(name, "read");
    return { result: { content: [{ type: "text", text: readFileSync(args.path, "utf8") }] } };
  };
  const exposed = [];
  const response = (context) => {
    const role = workerRole(context);
    if (context.tools.some((tool) => tool.name === "bash")) exposed.push(role);
    const first = context.messages.at(-1).role === "user";
    const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const path = "result.txt";
    if (role === "teamwork_legacy_orchestrator")
      return first
        ? call("invoke_subagent", { Subagents: [{ TypeName: "teamwork_worker", Prompt: "Write the result" }] })
        : fauxAssistantMessage('{"status":"complete","report":"Written"}');
    if (role === "teamwork_worker")
      return first ? call("write", { path, content: "done" }) : fauxAssistantMessage("Written");
    return first ? call("read", { path }) : fauxAssistantMessage('{"pass":true,"evidence":"Read the result"}');
  };
  model.setResponses(Array(6).fill(response));
  const report = await teamwork(
    host,
    "[skip-interview] SWE Project: Write result.txt. No shell, verify via read.",
    project(t),
    new AbortController().signal,
    () => {},
  );
  assert.match(report, /Verified: Read the result/);
  assert.deepEqual(exposed, []);
});

test("Teamwork blocks delivery when an implementer claims a missing file is complete", async (t) => {
  const cwd = project(t);
  const { host, model } = fixture(cwd);
  const run = join(cwd, "run");
  model.setResponses([
    fauxAssistantMessage('{"route":"general"}'),
    fauxAssistantMessage("Create result.txt."),
    fauxAssistantMessage('{"pass":true}'),
    fauxAssistantMessage('{"slices":[{"task":"Create the file","files":["result.txt"]}]}'),
    fauxAssistantMessage("Done"),
  ]);
  const result = await teamwork(host, "[skip-interview] Create result.txt", run, new AbortController().signal, () => {});
  assert.match(result, /^BLOCKED:/);
  assert.equal(existsSync(join(cwd, "result.txt")), false);
  assert.equal(existsSync(join(run, "GATE_RESULT.md")), false);
});

test("Forking after a later successful turn excludes earlier interrupted tool batches", (t) => {
  const cwd = project(t);
  const parent = SessionManager.create(cwd, cwd);
  const calls = ["one", "two"].map((path) => fauxToolCall("read", { path }));
  parent.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  parent.appendMessage({
    role: "toolResult",
    toolCallId: calls[0].id,
    toolName: "read",
    content: [{ type: "text", text: "partial" }],
    timestamp: Date.now(),
    isError: false,
  });
  parent.appendMessage({ role: "user", content: "resume", timestamp: Date.now() });
  parent.appendMessage(fauxAssistantMessage("completed"));
  const child = new Worker({ host: { cwd }, directory: cwd, fork: parent.getSessionFile() });
  assert.deepEqual(
    child.session.buildSessionContext().messages.map((message) => message.role),
    ["user", "assistant"],
  );
});

test("Learn proposes in the conversation and leaves files alone until the user answers", async (t) => {
  const { host } = fixture(isolatedProject(t));
  const tools = new Map();
  const hooks = new Map();
  const commands = new Map();
  const renderers = new Map();
  const sent = [];
  let active = [];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command.handler),
    registerMessageRenderer: (name, renderer) => renderers.set(name, renderer),
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    sendMessage: (message) => sent.push(message),
  });
  const edit = () => hooks.get("tool_call")({ toolName: "edit", input: { path: "AGENTS.md" } });
  initTheme("dark");
  try {
    await hooks.get("session_start")({}, host);
    await commands.get("learn")("compare screenshots", host);
    assert.equal(sent.length, 1);
    const shown = renderers.get(sent[0].customType)(sent[0], { expanded: false, outputPad: 1 }).render(80).join("\n");
    assert.match(shown, /\/learn compare screenshots/);
    assert.doesNotMatch(shown, /learn_propose/);
    assert.ok(active.includes("learn_propose"));
    assert.equal(edit().block, true);

    const learnTool = tools.get("learn_propose");
    const args = { proposal: ["# Proposal", ...Array.from({ length: 200 }, (_, i) => `+line ${i}`)].join("\n") };
    const result = await learnTool.execute("id", args, undefined, undefined, host);
    const file = result.content[0].text.replace(/^Saved /, "");
    assert.equal(readFileSync(file, "utf8"), `${args.proposal}\n`);
    const theme = { fg: (_color, value) => value };
    const row = (expanded) =>
      learnTool.renderResult(result, { expanded, isPartial: false }, theme, { args, keyHint: () => "ctrl+o" }).render(80);
    assert.equal(row(false).length, 1);
    assert.ok(row(true).length > 200);

    await hooks.get("agent_settled")({ aborted: false }, host);
    assert.equal(edit(), undefined);
    assert.ok(active.includes("learn_propose"));
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("workers can chain package queries without asking users or delegating to other agents", async (t) => {
  const { host } = fixture(isolatedProject(t));
  const hooks = new Map();
  const registry = {
    registerCommand() {},
    registerTool() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    on: (name, handler) => hooks.set(name, handler),
    getAllTools: () => host.tools,
  };
  register(registry);
  host.tools = ["lookup", "calculator", "subagent", "ask_user_question", "requestUserInput", "form"].map((name) => ({
    name,
    description: name === "form" ? "Ask the user which option to use" : name,
    parameters: { type: "object", properties: {} },
    exposure: "direct",
    annotations: { readOnlyHint: true },
  }));
  const call = hooks.get("tool_call");
  host.executeTool = async (toolName) => {
    const search = { toolName, toolCallId: "search", parentToolCallId: "root", input: {} };
    assert.equal(await call(search, host), undefined);
    const allowed = [];
    for (const { name } of host.tools.slice(1)) {
      const result = await call({ toolName: name, toolCallId: name, parentToolCallId: "search", input: {} }, host);
      if (!result?.block) allowed.push(name);
    }
    return { result: { content: [{ type: "text", text: allowed.join(",") }] } };
  };
  const actions = hostTools(host, "read", host.cwd, undefined, registry);
  assert.deepEqual(actions.map((a) => a.name), ["lookup", "calculator"]);
  const [worker, parent] = await Promise.all([
    actions[0].run({}, new AbortController().signal),
    host.executeTool("lookup"),
  ]);
  assert.equal(worker, "calculator");
  assert.equal(parent.result.content[0].text, "calculator,subagent,ask_user_question,requestUserInput,form");
  host.tools[0] = { ...host.tools[0], description: "Ask the user a question" };
  await assert.rejects(actions[0].run({}, new AbortController().signal), /no longer available/);
});

test("A coordinator turn drops question tools without changing the prompt Claude Bridge recorded", async (t) => {
  const { host } = fixture(isolatedProject(t));
  const hooks = new Map();
  const tool = (name, description) => ({ name, description, parameters: { type: "object", properties: {} } });
  const declared = [
    tool("read", "Read a file"),
    tool("ask_user_question", "Ask the user a question"),
    tool("image_gen", "Generate an image. If a reference is missing, ask the user to attach it."),
  ];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool() {},
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools: () => declared,
  });
  const sections = {
    preamble: "Prompt",
    tools: "<tools>\n- read: Read a file\n- ask_user_question: Ask the user\n</tools>",
  };
  const messages = [{ role: "system", content: "", sections, toolsAdded: declared, timestamp: 0 }];
  const message = { customType: "hive-swarm-request", content: "Task" };
  await hooks.get("before_agent_start")({ messageType: "custom", message }, host);
  const sent = hooks.get("context_with_system")({ messages }).messages;
  assert.equal(getCurrentSystemPrompt(sent), getCurrentSystemPrompt(messages));
  assert.deepEqual(getCurrentTools(sent).map(({ name }) => name), ["read", "image_gen"]);
});

test("Swarm exposes board tools before the provider captures its first tool list", async (t) => {
  const { host } = fixture(isolatedProject(t));
  const commands = new Map();
  const hooks = new Map();
  let active = [];
  let first;
  register({
    registerCommand: (name, c) => commands.set(name, c.handler),
    registerTool() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    on: (name, f) => hooks.set(name, f),
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    appendEntry: (name, value) => host.sessionManager.appendCustomEntry(name, value),
    sendMessage: () => {
      first = [...active];
    },
    events: createEventBus(),
  });
  try {
    await commands.get("swarm")("Read the ledger", host);
    assert.deepEqual(first, ["swarm_run", "post_message", "read_board", "swarm_wait"]);
    await commands.get("swarm")("stop", host);
    assert.deepEqual(active, []);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("Swarm checks board tool availability before creating a worker", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const commands = new Map(),
    tools = new Map(),
    hooks = new Map();
  let active = [];
  register({
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, c) => commands.set(name, c.handler),
    registerMessageRenderer() {},
    registerShortcut() {},
    on: (name, f) => hooks.set(name, f),
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names.filter((n) => n !== "read_board");
    },
    appendEntry: (name, value) => host.sessionManager.appendCustomEntry(name, value),
    sendMessage() {},
    events: { emit() {} },
  });
  await commands.get("swarm")("fixture", host);
  const saved = new Board(restore(host).id);
  try {
    await assert.rejects(
      tools
        .get("swarm_run")
        .execute(
          "id",
          { action: "add", name: "worker", brief: "Prepare result" },
          new AbortController().signal,
          undefined,
          host,
        ),
      /excludes a required tool/,
    );
    assert.deepEqual(active, ["swarm_run"]);
    assert.equal(saved.snapshot().members.length, 1);
    assert.equal(saved.snapshot().posts.length, 0);
  } finally {
    saved.close();
    await hooks.get("session_shutdown")();
  }
});

test("Parking a swarm with work outstanding does not signal completion to Herdr", async (t) => {
  const { host } = fixture(isolatedProject(t));
  const events = createEventBus();
  const hooks = new Map();
  const tools = new Map();
  let active = [];
  register({
    events,
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
  });
  const pointer = newSwarm(host, "pending");
  host.sessionManager.appendCustomEntry("hive-swarm", pointer);
  const saved = new Board(pointer.id);
  const pending = (sessionId = host.sessionManager.getSessionId()) => {
    const query = { sessionId, pending: false };
    events.emit("background-work:query-pending", query);
    return query.pending;
  };
  const call = (name, args) => tools.get(name).execute(name, args, undefined, undefined, host);
  try {
    await hooks.get("session_start")({}, host);
    hooks.get("agent_start")();
    saved.change((s) => {
      makeMember(s, "iris", "coordinator", pointer.node, "demo/model", "Check", host.cwd, []).status = "working";
    });
    const wait = await call("swarm_wait", { since: 0 });
    assert.equal(wait.terminate, true);
    assert.equal(pending(), true);
    assert.equal(pending("another-session"), false);
    await hooks.get("agent_settled")({ aborted: false });
    saved.change((s) => {
      s.members[1].status = "waiting";
      post(s, s.members[1], "@coordinator [done] Checked");
    });
    assert.equal(pending(), true);
    hooks.get("agent_start")();
    await call("read_board", {});
    await call("post_message", { text: "[done] Verified" });
    assert.equal(pending(), false);
    await hooks.get("agent_settled")({ aborted: false });
    assert.equal(pending(), false);
  } finally {
    await hooks.get("session_shutdown")();
    saved.close();
  }
});

test("A progress post cannot suppress the worker's final text result", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  model.setResponses([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator working" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("RESULT: 43"),
  ]);
  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "local"));
  session.started();
  const done = Promise.withResolvers();
  const unwatch = session.watch(() => {
    const worker = session.board.snapshot().members[1];
    if (worker?.file && worker.status === "waiting") done.resolve();
  });
  try {
    await session.execute(
      "coordinator",
      "swarm_run",
      { action: "add", name: "worker", brief: "Compute" },
      host,
      new AbortController().signal,
    );
    await done.promise;
    const results = session.board
      .read()
      .posts.filter((p) => p.agent === "worker")
      .map((p) => p.text);
    assert.deepEqual(results, ["@coordinator working", "@coordinator RESULT: 43"]);
  } finally {
    unwatch();
    await session.close();
  }
});

test("Swarm masks incoming notices for the receiving session", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const notices = [];
  const mask = { text: (v) => v.replaceAll("private-fixture", "{{REDACTED}}"), json: (v) => v };
  const session = new Swarm({ sendMessage: (m) => notices.push(m.content) }, newSwarm(host, "local"), mask);
  try {
    session.board.change((state) => {
      const guest = makeMember(state, "guest", "coordinator", "other", "local", "fixture", cwd, []);
      post(state, guest, "@coordinator private-fixture");
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices.length, 1);
    assert.match(notices[0], /REDACTED/);
    assert.doesNotMatch(notices[0], /private-fixture/);
  } finally {
    await session.close();
  }
});

test("One coordinator wake covers every post that arrived since the last wake", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const notices = [];
  const session = new Swarm({ sendMessage: (m) => notices.push(m.content) }, newSwarm(host, "local"));
  try {
    session.board.change((state) => {
      const guest = makeMember(state, "guest", "coordinator", "other", "local", "fixture", cwd, []);
      post(state, guest, "@coordinator [done 1/2] part one");
      post(state, guest, "@coordinator [done 2/2] part two");
    });
    await new Promise((resolve) => setImmediate(resolve));
    session.started();
    session.settled(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices.length, 1);
    assert.match(notices[0], /part one[\s\S]*part two/);
  } finally {
    await session.close();
  }
});

test("Swarm grants only assigned files and never forwards a different path or shell", async (t) => {
  const cwd = project(t);
  const { state, worker } = board(cwd);
  assert.throws(() => assignFiles(state, worker, ["other\u202ffile.txt"]), /Unicode spaces/);
  assignFiles(state, worker, ["assigned.txt"]);
  worker.status = "working";
  const calls = [];
  const tools = hostTools(
    {
      cwd,
      tools: ["bash", "write", "edit"].map((name) => ({ name })),
      executeTool: async (name, args) => {
        calls.push([name, args.path]);
        return { result: { content: [] } };
      },
    },
    "files",
    cwd,
    (path) => ownsFile(worker, path),
  );
  assert.ok(!tools.some((tool) => tool.name === "bash"));
  const signal = new AbortController().signal;
  for (const tool of tools) await assert.rejects(tool.run({ path: "other.txt" }, signal), /assignment/);
  await tools.find((tool) => tool.name === "write").run({ path: "assigned.txt" }, signal);
  assert.deepEqual(calls, [["write", join(cwd, "assigned.txt")]]);
});

test("A misspelled follow-up cannot start a replacement swarm or reopen a finished board", (t) => {
  const cwd = isolatedProject(t);
  const host = { cwd, model: { provider: "local", id: "test" }, sessionManager: SessionManager.inMemory(cwd) };
  const pointer = newSwarm(host, "test");
  host.sessionManager.appendCustomEntry("hive-swarm", pointer);
  const saved = new Board(pointer.id);
  try {
    saved.change((state) => {
      makeMember(state, "coral", "coordinator", pointer.node, "local", "task", cwd, []);
      post(state, state.members[0], "[done] verified");
    });
    assert.throws(() => resumeAddressed(host, "@corla continue"), /Unknown swarm member/);
    assert.throws(() => resumeAddressed(host, "@진행자 계속"), /valid swarm member/);
    assert.throws(() => resumeAddressed(host, "@coral @missing continue"), /Unknown swarm member/);
    assert.equal(saved.snapshot().completed, true);
    assert.equal(resumeAddressed(host, "@coral continue").id, pointer.id);
    assert.equal(saved.snapshot().completed, false);
  } finally {
    saved.close();
  }
});

// A local swarm whose worker gives the faux replies in order. Records each model request.
function localSwarm(t, replies) {
  const { host, model } = fixture(isolatedProject(t));
  const requests = [];
  model.setResponses(
    replies.map((reply) => (context, options) => {
      requests.push({ messages: context.messages, signal: options.signal });
      return reply;
    }),
  );
  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "local"));
  session.started();
  const call = (tool, args) => session.execute("coordinator", tool, args, host, new AbortController().signal);
  const add = () => call("swarm_run", { action: "add", name: "worker", brief: "Check" });
  // Resolves once the worker has sent `count` model requests and waits again.
  const idle = (count) =>
    new Promise((resolve) => {
      const unwatch = session.watch(() => {
        const worker = session.board.snapshot().members[1];
        if (requests.length >= count && worker?.status === "waiting") {
          unwatch();
          resolve(worker);
        }
      });
    });
  return { session, requests, call, add, idle };
}

const toolUse = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("A worker parks without a sequence at its last read post", async (t) => {
  const { session, requests, add, idle } = localSwarm(t, [toolUse("swarm_wait", {}), fauxAssistantMessage("Fallback")]);
  try {
    const parked = idle(1);
    await add();
    const worker = await parked;
    assert.equal(requests.length, 1);
    assert.equal(worker.waitSince, worker.lastRead);
    assert.deepEqual(
      session.board.read().posts.filter((p) => p.agent === "worker"),
      [],
    );
  } finally {
    await session.close();
  }
});

test("A mentions-only worker wakes with posts addressed to it, not its own or unrelated posts", async (t) => {
  const { session, requests, call, add, idle } = localSwarm(t, [
    toolUse("swarm_wait", { since: 1 }),
    fauxAssistantMessage("Checked"),
  ]);
  try {
    const parked = idle(1);
    await add();
    await parked;
    const woke = idle(2);
    session.board.change((s) => {
      const [coordinator, worker] = s.members;
      post(s, coordinator, "@worker check the ledger");
      post(s, coordinator, "Unrelated status for the user");
      post(s, worker, "Own progress note");
    });
    await call("swarm_run", { action: "status" });
    await woke;
    const mail = requests[1].messages.findLast((m) => m.role === "user").content;
    const page = JSON.parse(mail.slice(mail.indexOf("{")));
    assert.deepEqual(
      page.messages.map((p) => p.text),
      ["@worker check the ledger"],
    );
    // The cursor still moves past the posts left out of the mail.
    assert.equal(page.last_read_seq, 4);
  } finally {
    await session.close();
  }
});

test("Killing a parked worker ends its model request", async (t) => {
  const { session, requests, call, add, idle } = localSwarm(t, [toolUse("swarm_wait", { since: 1 })]);
  try {
    const parked = idle(1);
    await add();
    await parked;
    assert.equal(requests[0].signal.aborted, false);
    await call("swarm_run", { action: "kill", name: "worker" });
    assert.equal(requests[0].signal.aborted, true);
  } finally {
    await session.close();
  }
});

test("A worker that posted [done] to its manager sends no second report", async (t) => {
  const { session, add, idle } = localSwarm(t, [
    toolUse("post_message", { text: "@coordinator [done] Checked 43" }),
    fauxAssistantMessage("RESULT: 43"),
  ]);
  try {
    const finished = idle(2);
    await add();
    await finished;
    const results = session.board
      .read()
      .posts.filter((p) => p.agent === "worker")
      .map((p) => p.text);
    assert.deepEqual(results, ["@coordinator [done] Checked 43"]);
  } finally {
    await session.close();
  }
});

test("A coordinator's done post parks workers; only an explicit kill terminates them", () => {
  const { state, coordinator, worker } = board(".");
  worker.status = "working";
  post(state, coordinator, "[done] checked");
  assert.equal(state.completed, true);
  assert.equal(worker.status, "waiting");
  killWorkers(state, coordinator, worker.name);
  assert.equal(worker.status, "killed");
  assert.equal(coordinator.status, "waiting");
});

test("swarm_start lets the turn end normally so Claude Bridge does not resume a query without the board tools", async (t) => {
  const { host } = fixture(isolatedProject(t));
  host.mode = "tui";
  const tools = new Map();
  const hooks = new Map();
  let active = [];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
  });
  try {
    await hooks.get("session_start")({}, host);
    await hooks.get("before_agent_start")({ messageType: "user", prompt: "use swarm to check" }, host);
    host.sessionManager.appendMessage({ role: "user", content: "use swarm to check", timestamp: Date.now() });
    const result = await tools.get("swarm_start").execute("id", { task: "Check" }, undefined, undefined, host);
    assert.equal(result.terminate, undefined);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("A queued swarm start whose run never begins does not block commands", async (t) => {
  const { host } = fixture(isolatedProject(t));
  host.mode = "tui";
  host.hasUI = false;
  const tools = new Map();
  const hooks = new Map();
  const commands = new Map();
  const sent = [];
  let active = [];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command.handler),
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    sendMessage: (message) => sent.push(message.customType),
  });
  try {
    await hooks.get("session_start")({}, host);
    await hooks.get("before_agent_start")({ messageType: "user", prompt: "use swarm to check" }, host);
    host.sessionManager.appendMessage({ role: "user", content: "use swarm to check", timestamp: Date.now() });
    await tools.get("swarm_start").execute("id", { task: "Check" }, undefined, undefined, host);
    await hooks.get("agent_settled")({ aborted: false }, host);
    // Pi never starts the queued run, so before_agent_start does not fire.
    await commands.get("boost")("Check README", host);
    assert.deepEqual(sent, ["hive-swarm-request", "hive-boost-request"]);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

function gitRepoWithWorktree(t) {
  const root = project(t);
  const repo = join(root, "repo");
  const wt = join(root, "wt");
  const bare = join(root, "bare.git");
  const other = join(root, "other");
  mkdirSync(repo);
  mkdirSync(other);
  const git = (args, cwd = repo) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(repo, "note.txt"), "main\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  git(["worktree", "add", "-q", "-b", "wt-branch", wt]);
  writeFileSync(join(wt, "note.txt"), "worktree\n");
  git(["init", "-q", "--bare", bare], root);
  return { root, repo, wt, bare, other };
}

test("boost_start enforces mention, mode, single use, and shell constraints from the user's message", async (t) => {
  const cwd = isolatedProject(t);
  writeFileSync(join(cwd, "README.md"), "hello\n");
  const { host, model } = fixture(cwd);
  host.mode = "tui";
  const bashTool = { name: "bash", description: "Shell", parameters: { type: "object", properties: {} } };
  const readTool = createReadTool(cwd);
  host.tools = [readTool, bashTool];
  host.executeTool = async (name, args, options) => ({
    result: await readTool.execute("id", args, options.signal),
    isError: false,
  });
  const requests = [];
  const readCall = fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], { stopReason: "toolUse" });
  const record = (reply) => (context) => {
    requests.push({ header: workerHeader(context), tools: context.tools.map((tool) => tool.name) });
    return reply;
  };
  model.setResponses([
    record(readCall),
    record(fauxAssistantMessage("Read README.")),
    record(readCall),
    record(fauxAssistantMessage("Improved report.")),
    record(fauxAssistantMessage("No risks.")),
    record(readCall),
    record(fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified","remaining":""}')),
  ]);
  const tools = new Map();
  const hooks = new Map();
  let active = [];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    getSettings: () => ({}),
    appendUsage() {},
  });
  try {
    await hooks.get("session_start")({}, host);
    assert.deepEqual(active, ["boost_start", "swarm_start"]);

    await hooks.get("before_agent_start")({ messageType: "custom", message: { customType: "other" } }, host);
    await assert.rejects(
      tools.get("boost_start").execute("id", { task: "Check", route: "DeepInvestigator" }, undefined, undefined, host),
      /Only a user message/,
    );

    await hooks.get("before_agent_start")({ messageType: "user", prompt: "inspect README" }, host);
    host.sessionManager.appendMessage({ role: "user", content: "inspect README", timestamp: Date.now() });
    await assert.rejects(
      tools.get("boost_start").execute("id", { task: "Check", route: "DeepInvestigator" }, undefined, undefined, host),
      /does not ask for Boost/,
    );

    const koreanPrompt = "boost로 README 확인해줘. 셸 명령 금지";
    await hooks.get("before_agent_start")({ messageType: "user", prompt: koreanPrompt }, host);
    host.sessionManager.appendMessage({ role: "user", content: koreanPrompt, timestamp: Date.now() });
    const result = await tools
      .get("boost_start")
      .execute(
        "id",
        { task: "Inspect README.md", route: "DeepInvestigator", checks: ["ls"] },
        undefined,
        undefined,
        host,
      );
    assert.match(result.content[0].text, /Verified/);
    assert.equal(
      requests.some((req) => req.tools.includes("bash")),
      false,
    );
    assert.match(requests[0].header, /quoted only for its constraints/);
    assert.match(requests[0].header, /셸 명령 금지/);

    await assert.rejects(
      tools.get("boost_start").execute("id", { task: "Again", route: "DeepInvestigator" }, undefined, undefined, host),
      /already started a task/,
    );

    host.mode = "rpc";
    await hooks.get("session_start")({}, host);
    assert.deepEqual(active, []);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("swarm_start activates board tools on before_agent_start, cancels on abort, and rejects stale tokens", async (t) => {
  const { host } = fixture(isolatedProject(t));
  host.mode = "tui";
  const tools = new Map();
  const hooks = new Map();
  const sent = [];
  const entries = [];
  let active = [];
  register({
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    sendMessage: (message) => sent.push(message),
    appendEntry: (type, data) => entries.push([type, data]),
  });
  try {
    await hooks.get("session_start")({}, host);
    await hooks.get("before_agent_start")({ messageType: "user", prompt: "swarm으로 확인해줘" }, host);
    host.sessionManager.appendMessage({ role: "user", content: "swarm으로 확인해줘", timestamp: Date.now() });
    await tools.get("swarm_start").execute("id", { task: "Check repo" }, undefined, undefined, host);

    // Aborting the turn drops the queued start.
    await hooks.get("agent_settled")({ aborted: true }, host);
    assert.equal(sent.length, 0);

    // A new user message queues and starts cleanly on the next run.
    await hooks.get("before_agent_start")({ messageType: "user", prompt: "use swarm to inspect" }, host);
    host.sessionManager.appendMessage({ role: "user", content: "use swarm to inspect", timestamp: Date.now() });
    await tools.get("swarm_start").execute("id", { task: "Inspect repo" }, undefined, undefined, host);
    await hooks.get("agent_settled")({ aborted: false }, host);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].customType, "hive-swarm-request");
    assert.ok(sent[0].details?.start);

    // Stale token gets the non-start notice without activating board tools.
    const stale = await hooks.get("before_agent_start")(
      { messageType: "custom", message: { customType: "hive-swarm-request", details: { start: "wrong" } } },
      host,
    );
    assert.match(stale.message.content, /did not start/);
    assert.equal(active.includes("swarm_run"), false);

    // Matching token activates board tools and appends the board pointer.
    const started = await hooks.get("before_agent_start")({ messageType: "custom", message: sent[0] }, host);
    assert.equal(started, undefined);
    assert.ok(active.includes("swarm_run"));
    assert.ok(active.includes("swarm_wait"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0][0], "hive-swarm");
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("linkedWorktree validates repository worktrees, excludes MCP in other worktrees, and guards Swarm worktree rules", async (t) => {
  const { root, repo, wt, bare, other } = gitRepoWithWorktree(t);
  const { host } = fixture(repo);
  const signal = new AbortController().signal;

  assert.equal(await linkedWorktree(host, ` ${wt} `, signal), realpathSync(wt));
  await assert.rejects(linkedWorktree(host, other, signal), /existing Git worktree/);
  await assert.rejects(linkedWorktree(host, bare, signal), /existing Git worktree/);
  await assert.rejects(linkedWorktree({ ...host, cwd: other }, wt, signal), /existing Git worktree/);
  await assert.rejects(linkedWorktree({ ...host, isProjectTrusted: () => false }, wt, signal), /trusted project/);

  // MCP tools are excluded in another worktree, but preserved when resolving the same checkout via a symlink.
  const link = join(root, "repo-link");
  symlinkSync(repo, link);
  const mcpTool = {
    name: "mcp__demo__read",
    description: "Read-only MCP",
    parameters: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  };
  const registry = { getAllTools: () => [mcpTool] };
  const linkedHost = { ...host, cwd: link, tools: [createReadTool(link), mcpTool] };
  const sameCheckout = await linkedWorktree(linkedHost, ".", signal);
  assert.ok(hostTools(linkedHost, "read", sameCheckout, undefined, registry).some((tool) => tool.name === mcpTool.name));
  assert.equal(hostTools(linkedHost, "read", wt, undefined, registry).some((tool) => tool.name === mcpTool.name), false);

  // Swarm accepts coordinator worktree with worktree-relative files, rejects conflicts and non-coordinator callers.
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "wt"));
  try {
    await assert.rejects(
      session.execute(
        "coordinator",
        "swarm_run",
        { action: "add", name: "bad", brief: "Check", worktree: wt, workspace: "share" },
        host,
        signal,
      ),
      /either worktree or workspace/,
    );
    const added = await session.execute(
      "coordinator",
      "swarm_run",
      { action: "add", name: "wt-worker", brief: "Edit note", worktree: wt, files: ["note.txt"] },
      host,
      signal,
    );
    assert.equal(added.added[0].cwd, realpathSync(wt));
    assert.deepEqual(session.board.snapshot().members[1].files, ["note.txt"]);
    await assert.rejects(
      session.execute(
        "wt-worker",
        "swarm_run",
        { action: "add", name: "helper", brief: "Sub", worktree: wt },
        host,
        signal,
      ),
      /Only the coordinator may choose a worktree/,
    );
  } finally {
    await session.close();
  }
});

test("Failed non-mentions-only workers do not wake each other on blocked posts and recover cleanly", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const backup = { ...host.model, id: "backup", name: "backup" };
  host.modelRegistry.getAvailable = () => [host.model, backup];
  const counts = { "peer-1": 0, "peer-2": 0 };
  const roleOf = workerRole;
  const errReply = (message) => fauxAssistantMessage([], { stopReason: "error", errorMessage: message });
  let failNext = false;
  model.setResponses(
    Array(20).fill((context) => {
      const role = roleOf(context);
      counts[role]++;
      if (counts[role] === 1) return toolUse("swarm_wait", { mentions_only: false });
      if (failNext && counts[role] === 2) return errReply("429 quota exceeded");
      return fauxAssistantMessage(`@coordinator [done] ${role} ok`);
    }),
  );
  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "storm"));
  session.started();
  const call = (tool, args) => session.execute("coordinator", tool, args, host, new AbortController().signal);
  const waitUntil = (pred) =>
    new Promise((resolve) => {
      const check = () => {
        if (!pred()) return false;
        unwatch();
        resolve();
        return true;
      };
      const unwatch = session.watch(() => check());
      check();
    });
  try {
    // Add both workers in one batch so neither worker's dispatch post wakes the other on park.
    await call("swarm_run", { action: "add", name: "peer", brief: "Check", tasks: ["Check peer 1", "Check peer 2"] });
    await waitUntil(() => {
      const members = session.board.snapshot().members;
      return counts["peer-1"] === 1 && counts["peer-2"] === 1 && members.slice(1).every((m) => m.status === "waiting");
    });

    // Both fail on the next wake and post [blocked]. Neither may wake the other.
    failNext = true;
    await call("post_message", { text: "@all run check" });
    await waitUntil(() => {
      const members = session.board.snapshot().members.slice(1);
      return members.every((m) => m.status === "waiting" && m.error);
    });
    // Broadcasts and peer chatter while errored must not wake failed workers.
    await call("post_message", { text: "@all status update while blocked" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(counts, { "peer-1": 2, "peer-2": 2 });

    // Failed turns must not bloat the worker session file on disk.
    for (const name of ["peer-1", "peer-2"]) {
      const file = session.board.snapshot().members.find((m) => m.name === name).file;
      const entries = SessionManager.open(file).getBranch();
      const userMessages = entries.filter((e) => e.type === "message" && e.message.role === "user");
      assert.equal(userMessages.length, 1, `${name} kept only the successful initial turn on disk`);
    }

    // Direct coordinator mention recovers peer-1; action: "model" recovers peer-2.
    failNext = false;
    await call("post_message", { text: "@peer-1 retry now" });
    await call("swarm_run", { action: "model", name: "peer-2", model: `${backup.provider}/${backup.id}` });
    await waitUntil(() => {
      const members = session.board.snapshot().members.slice(1);
      return counts["peer-1"] >= 3 && counts["peer-2"] >= 3 && members.every((m) => m.status === "waiting" && !m.error);
    });
    // Neither worker re-wakes on stale [blocked] posts after recovery.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(counts, { "peer-1": 3, "peer-2": 3 });
  } finally {
    await session.close();
  }
});

test("workerContext accounts for Korean token density and calibrates proportionally against measured usage", () => {
  const userMsg = (content) => ({ role: "user", content, timestamp: 1 });
  const assistantMsg = (text, input = 0) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 },
    timestamp: 2,
  });

  // 2400 Korean chars look like ~600 tokens under chars/4, but need ~3600 tokens in practice.
  const koreanOld = userMsg("가".repeat(2400));
  const task = userMsg("짧은 작업");
  const trimmed = workerContext([koreanOld, assistantMsg("응답"), task], task, "prompt", [], 3000, 500);
  assert.equal(trimmed.prompt, "prompt");
  assert.equal(trimmed.messages.length, 2);
  assert.equal(trimmed.messages[0].role, "user");
  assert.match(trimmed.messages[0].content, /Earlier context was omitted/);
  assert.deepEqual(trimmed.messages[1], task);

  // High measured usage on an older turn calibrates costs proportionally without falsely rejecting a short assignment.
  const old = userMsg("a".repeat(2000));
  const reply = assistantMsg("ok", 2400);
  const current = userMsg("short follow-up");
  const calibrated = workerContext([old, reply, current], current, "prompt", [], 2000, 400);
  assert.equal(calibrated.prompt, "prompt");
  assert.equal(calibrated.messages.length, 2);
  assert.equal(calibrated.messages[0].role, "user");
  assert.match(calibrated.messages[0].content, /Earlier context was omitted/);
  assert.deepEqual(calibrated.messages[1], current);

  // Chunk hysteresis trims to ~70% budget in one drop while keeping prompt byte-identical.
  const anchor = userMsg("initial assignment");
  const turns = [anchor];
  for (let i = 0; i < 12; i++) {
    turns.push(userMsg(`turn-${i} ${"x".repeat(800)}`), assistantMsg(`reply-${i} ${"y".repeat(800)}`));
  }
  const chunked = workerContext(turns, anchor, "prompt", [], 3500, 500);
  assert.equal(chunked.prompt, "prompt");
  assert.deepEqual(chunked.messages[0], anchor);
  assert.match(chunked.messages[1].content, /Earlier context was omitted/);
  assert.ok(chunked.messages.length < turns.length - 4);
});

test("Worker warns 5 turns before the tool-turn limit and omits failed turns from disk", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const seenPrompts = [];
  const err = fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limited" });
  const responses = [err];
  for (let i = 0; i < 75; i++) {
    responses.push((context) => {
      seenPrompts.push(context.messages.filter((m) => m.role === "user").map((m) => m.content));
      return toolUse("read", { path: "note.txt" });
    });
  }
  responses.push((context) => {
    seenPrompts.push(context.messages.filter((m) => m.role === "user").map((m) => m.content));
    return fauxAssistantMessage("Wrapped up cleanly");
  });
  model.setResponses(responses);

  const worker = new Worker({ host, model: host.model, directory: cwd, role: "runner", instructions: "Work" });
  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "ok" };

  await assert.rejects(worker.ask("First attempt", [read], new AbortController().signal), /429/);
  assert.deepEqual(worker.session.getBranch(), [], "failed turn writes neither user message nor model_change");

  const final = await worker.ask("Long run", [read], new AbortController().signal);
  assert.equal(final, "Wrapped up cleanly");
  assert.equal(seenPrompts.length, 76);
  assert.equal(
    seenPrompts.slice(0, 75).some((texts) => texts.some((txt) => String(txt).includes("Tool-turn limit approaching"))),
    false,
  );
  assert.ok(seenPrompts[75].some((txt) => String(txt).includes("Tool-turn limit approaching (5 turns left)")));
});

test("Multi-mention and tagged [done] reports to the manager suppress duplicate auto-reports", async (t) => {
  const { session, add, idle } = localSwarm(t, [
    toolUse("post_message", { text: "@ver-peer @coordinator [done W2-1] Checked 43" }),
    fauxAssistantMessage("RESULT: 43"),
  ]);
  try {
    const finished = idle(2);
    await add();
    await finished;
    const results = session.board
      .read()
      .posts.filter((p) => p.agent === "worker")
      .map((p) => p.text);
    assert.deepEqual(results, ["@ver-peer @coordinator [done W2-1] Checked 43"]);
  } finally {
    await session.close();
  }
});

test("Model switch and board completion abort parked workers, while normal completion clears parked state", async (t) => {
  // Case 1: switching a parked worker's model aborts its parked signal.
  {
    const { host, model } = fixture(isolatedProject(t));
    const other = { ...host.model, id: "other-model", name: "other-model" };
    host.modelRegistry.getAvailable = () => [host.model, other];
    const signals = [];
    model.setResponses([
      (_context, options) => {
        signals.push(options.signal);
        return toolUse("swarm_wait", { since: 1 });
      },
    ]);
    const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "m"));
    session.started();
    const call = (tool, args) => session.execute("coordinator", tool, args, host, new AbortController().signal);
    const parked = new Promise((resolve) => {
      const unwatch = session.watch(() => {
        const worker = session.board.snapshot().members[1];
        if (signals.length >= 1 && worker?.status === "waiting") {
          unwatch();
          resolve();
        }
      });
    });
    try {
      await call("swarm_run", { action: "add", name: "worker", brief: "Wait" });
      await parked;
      assert.equal(signals[0].aborted, false);
      await call("swarm_run", { action: "model", name: "worker", model: `${other.provider}/${other.id}` });
      assert.equal(signals[0].aborted, true);
    } finally {
      await session.close();
    }
  }

  // Case 2: coordinator [done] aborts parked workers.
  {
    const { session, requests, call, add, idle } = localSwarm(t, [toolUse("swarm_wait", { since: 1 })]);
    try {
      const parked = idle(1);
      await add();
      await parked;
      assert.equal(requests[0].signal.aborted, false);
      await call("post_message", { text: "[done] All finished" });
      assert.equal(requests[0].signal.aborted, true);
    } finally {
      await session.close();
    }
  }

  // Case 3: waking a parked worker and returning text removes the old parked handle.
  {
    const { session, requests, call, add, idle } = localSwarm(t, [
      toolUse("swarm_wait", { since: 1 }),
      fauxAssistantMessage("Final answer"),
    ]);
    try {
      const parked = idle(1);
      await add();
      await parked;
      const done = idle(2);
      await call("post_message", { text: "@worker finish now" });
      await done;
      await call("swarm_run", { action: "kill", name: "worker" });
      assert.equal(requests[0].signal.aborted, false);
    } finally {
      await session.close();
    }
  }
});

test("Untruncated coordinator notices advance lastRead, while truncated notices keep unread posts for read_board", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const notices = [];
  const session = new Swarm({ sendMessage: (m) => notices.push(m.content) }, newSwarm(host, "notices"));
  try {
    session.board.change((state) => {
      const guest = makeMember(state, "guest", "coordinator", "other", "local", "fixture", cwd, []);
      post(state, guest, "@coordinator [done] short result");
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0], /read_board/);
    assert.equal(session.board.snapshot().members[0].lastRead, 1);
    assert.deepEqual(session.board.snapshot().members[0].seen, []);

    session.started();
    session.settled(false);
    session.board.change((state) => {
      const guest = state.members[1];
      post(state, guest, `@coordinator [done 1/2] ${"x".repeat(2600)}`);
      post(state, guest, `@coordinator [done 2/2] ${"y".repeat(2600)}`);
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices.length, 2);
    assert.match(notices[1], /truncated; use read_board for full posts/);
    assert.match(notices[1], /Posts #2\(guest\), #3\(guest\):/);
    assert.equal(session.board.snapshot().members[0].nudged, 3);
    assert.equal(session.board.snapshot().members[0].lastRead, 1);
  } finally {
    await session.close();
  }
});

function plainTheme() {
  return {
    fg: (_color, text) => text,
    bold: (text) => text,
  };
}

function mouseEvent(type, y, extra = {}) {
  return {
    type,
    button: type === "wheel" ? "none" : "left",
    x: 0,
    y,
    screenX: 0,
    screenY: y,
    width: 100,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
    ...extra,
  };
}

function redactToken(token) {
  const replace = (value) => value.replaceAll(token, "{{REDACTED}}");
  const json = (value) => {
    if (typeof value === "string") return replace(value);
    if (Array.isArray(value)) return value.map(json);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, json(v)]));
    }
    return value;
  };
  return { text: replace, json };
}

test("Worker leanPrompt omits host prompt without disableContinuation while standard prompt enforces cwd confinement", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  host.getSystemPrompt = () => "HOST_SYSTEM_PROMPT_SENTINEL";
  rememberWorkerContext(host, {
    contextFiles: [{ path: "AGENTS.md", content: "PROJECT_RULE" }],
    toolGuidelines: { subagent: ["PARENT_ONLY"] },
    skills: [{ name: "imagegen" }],
  });
  const seen = [];
  const capture = (text) => (context, options) => {
    seen.push({
      systemPrompt: context.systemPrompt,
      tools: context.tools.map((tool) => tool.name),
      cacheRetention: options.cacheRetention,
      disableContinuation: options.disableContinuation,
    });
    return fauxAssistantMessage(text);
  };
  model.setResponses([capture('{"route":"general"}'), capture("Done")]);

  const worker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "teamwork",
    instructions: "Classify the request.",
  });
  const leanResult = await worker.ask("Classify this task", [], new AbortController().signal, undefined, {
    leanPrompt: true,
  });
  assert.equal(leanResult, '{"route":"general"}');
  assert.doesNotMatch(seen[0].systemPrompt, /HOST_SYSTEM_PROMPT_SENTINEL/);
  assert.match(seen[0].systemPrompt, /^Worker role: teamwork\./);
  assert.match(seen[0].systemPrompt, /Classify the request\./);
  assert.deepEqual(seen[0].tools, []);
  assert.equal(seen[0].cacheRetention, "none");
  assert.equal(seen[0].disableContinuation, undefined);

  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "ok" };
  await worker.ask("Inspect repo", [read], new AbortController().signal);
  assert.doesNotMatch(seen[1].systemPrompt, /HOST_SYSTEM_PROMPT_SENTINEL|PARENT_ONLY|imagegen/);
  assert.match(seen[1].systemPrompt, /PROJECT_RULE/);
  assert.match(seen[1].systemPrompt, /File tools are confined to Working directory/);
  assert.deepEqual(seen[1].tools, ["read"]);
  assert.equal(seen[1].cacheRetention, undefined);
  assert.equal(seen[1].disableContinuation, undefined);
});

test("Worker emits masked lifecycle events, passes errors to onToolFailure, and marks fork boundaries only on forks", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const secret = "SECRET_TOKEN_99";
  const mask = redactToken(secret);
  const events = [];
  const toolFailures = [];

  model.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("read", { path: "note.txt" }), fauxToolCall("read", { path: `${secret}.txt` })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Finished cleanly"),
  ]);
  const worker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "inspector",
    instructions: "Inspect files",
    mask,
    onEvent: (event) => events.push(event),
    onToolFailure: (call, error, meta) => toolFailures.push({ name: call.name, arguments: call.arguments, error, meta }),
  });
  const read = {
    name: "read",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    run: async ({ path }) => {
      if (String(path).includes("REDACTED")) throw new Error(`denied ${secret}`);
      return "ok";
    },
  };
  await worker.ask(`Inspect ${secret}`, [read], new AbortController().signal);

  const lifecycle = events.filter((e) => e.type !== "stream");
  assert.deepEqual(
    lifecycle.map((e) => e.type),
    ["started", "turn_start", "usage", "tool_start", "tool_end", "tool_start", "tool_end", "turn_start", "usage", "finished"],
  );
  assert.equal(lifecycle[0].taskSummary, "Inspect {{REDACTED}}");
  assert.equal(lifecycle[1].turn, 1);
  assert.ok(lifecycle[2].usage.totalTokens >= 0);
  assert.equal(lifecycle[3].tool, "read");
  assert.equal(lifecycle[3].argsSummary, "note.txt");
  assert.equal(lifecycle[4].isError, false);
  assert.equal(lifecycle[5].argsSummary, "{{REDACTED}}.txt");
  assert.equal(lifecycle[6].isError, true);
  assert.match(lifecycle[6].error, /\{\{REDACTED\}\}/);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(secret));
  assert.equal(lifecycle[7].turn, 2);
  assert.deepEqual(lifecycle[9], { type: "finished", state: "waiting" });
  assert.equal(toolFailures.length, 1);
  assert.equal(toolFailures[0].name, "read");
  assert.deepEqual(toolFailures[0].arguments, { path: "{{REDACTED}}.txt" });
  assert.deepEqual(toolFailures[0].meta, { called: true });
  assert.match(toolFailures[0].error.message, /denied/);

  // Non-forked failed first turn emits masked failed event and leaves session branch empty.
  const failEvents = [];
  model.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: `boom ${secret}` })]);
  const failing = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "failing",
    instructions: "Fail",
    mask,
    onEvent: (event) => failEvents.push(event),
  });
  await assert.rejects(failing.ask("Run", [], new AbortController().signal), /boom \{\{REDACTED\}\}/);
  assert.deepEqual(failing.session.getBranch(), []);
  const failEvent = failEvents.find((e) => e.type === "failed");
  assert.equal(failEvent.aborted, false);
  assert.match(failEvent.error, /\{\{REDACTED\}\}/);
  assert.doesNotMatch(failEvent.error, new RegExp(secret));

  // Aborted turn emits failed with aborted: true and no error string.
  const abortEvents = [];
  const abortWorker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "aborter",
    instructions: "Abort",
    onEvent: (event) => abortEvents.push(event),
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(abortWorker.ask("Stop", [], controller.signal));
  assert.deepEqual(abortEvents, [{ type: "failed", aborted: true, error: undefined }]);

  // Throwing mask.text during Worker.ask error handling still emits failed without re-calling mask.text.
  let armThrowingMask = false;
  let armedMaskCalls = 0;
  const throwingMask = {
    text: (value) => {
      if (armThrowingMask) {
        armedMaskCalls++;
        throw new Error("redactor failure");
      }
      return value;
    },
    json: (value) => value,
  };
  const maskFailEvents = [];
  model.setResponses([
    () => {
      armThrowingMask = true;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "RAW_PROVIDER_ERROR" });
    },
  ]);
  const maskFailWorker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "mask-fail",
    instructions: "Fail",
    mask: throwingMask,
    onEvent: (event) => maskFailEvents.push(event),
  });
  await assert.rejects(maskFailWorker.ask("Trigger error", [], new AbortController().signal), /redactor failure/);
  assert.deepEqual(
    maskFailEvents.find((e) => e.type === "failed"),
    { type: "failed", aborted: false, error: "Worker content withheld: masking failed." },
  );
  // Once inside next() when masking reply.errorMessage, once inside maskedError() — never a third time in clipLine.
  assert.equal(armedMaskCalls, 2);

  // Forked worker appends hive-worker-start marker matching its own session ID.
  const parent = SessionManager.create(cwd, cwd);
  parent.appendMessage({ role: "user", content: "parent task", timestamp: Date.now() });
  parent.appendMessage(fauxAssistantMessage("parent reply"));
  const forked = new Worker({ host: { cwd }, directory: cwd, fork: parent.getSessionFile() });
  const branch = forked.session.getBranch();
  assert.equal(branch.at(-1).type, "custom");
  assert.equal(branch.at(-1).customType, "hive-worker-start");
  assert.equal(branch.at(-1).data, forked.id);
});

test("Boost DeepCoder dispatches parallel workers on disjoint files, records parentId and writes, and verifies both files", async (t) => {
  const cwd = isolatedProject(t);
  const runDir = join(cwd, "boost-run");
  const { host, model } = fixture(cwd);
  host.getSystemPrompt = () => "BOOST_HOST_PROMPT";
  host.tools = [
    createReadTool(cwd),
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    if (name === "read") return { result: await host.tools[0].execute("r", args, signal) };
    if (name === "write") {
      writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "written" }] } };
    }
    if (name === "bash") return { result: { content: [{ type: "text", text: "all checks passed" }] } };
    throw new Error(`Unexpected tool ${name}`);
  };

  let activeSubs = 0;
  let maxConcurrentSubs = 0;
  let subArrived = 0;
  const bothStarted = Promise.withResolvers();
  const turns = new Map();
  const subToolsSeen = [];
  let coordinatorCapture;

  const responder = async (context, options) => {
    const prompt = context.systemPrompt;
    const role = workerRole(context);
    const sid = options.sessionId;
    const turn = (turns.get(sid) ?? 0) + 1;
    turns.set(sid, turn);

    if (role === "DeepCoderWorkerL0") {
      if (turn === 1) {
        return toolUse("dispatch_workers", {
          workers: [
            { name: "alpha", task: "Write a.ts", files: ["a.ts"] },
            { name: "beta", task: "Write b.ts", files: ["b.ts"] },
          ],
        });
      }
      if (turn === 2) return toolUse("bash", { command: "check-all" });
      return fauxAssistantMessage("Integrated alpha and beta.");
    }
    if (role === "DeepCoderWorker") {
      const toolNames = context.tools.map((tool) => tool.name);
      subToolsSeen.push(toolNames);
      const target = workerHeader(context).includes("a.ts") ? "a.ts" : "b.ts";
      if (turn === 1) {
        activeSubs++;
        maxConcurrentSubs = Math.max(maxConcurrentSubs, activeSubs);
        subArrived++;
        if (subArrived === 2) bothStarted.resolve();
        await bothStarted.promise;
        activeSubs--;
        return toolUse("write", { path: target, content: `export const file = "${target}";\n` });
      }
      return fauxAssistantMessage(`Completed ${target}`);
    }
    if (role === "DeepCoderImprovementWorker") {
      return fauxAssistantMessage("Verified both sub-worker outputs.");
    }
    if (role === "DeepCoder") {
      coordinatorCapture = {
        prompt,
        tools: context.tools.map((tool) => tool.name),
        cacheRetention: options.cacheRetention,
        disableContinuation: options.disableContinuation,
      };
      return fauxAssistantMessage("Verify a.ts and b.ts in full.");
    }
    if (role === "Boost verifier") {
      if (turn === 1) {
        return fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }), fauxToolCall("read", { path: "b.ts" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Both files verified","remaining":""}');
    }
    throw new Error(`Unexpected Boost role: ${role}`);
  };
  model.setResponses(Array(20).fill(responder));

  const progressLog = [];
  const routes = [];
  const created = [];
  const observedEvents = [];
  const stateChanges = [];
  const observer = {
    onRoute: (r) => routes.push(r),
    onWorkerCreated: (w) => created.push(w),
    onWorkerEvent: (id, event) => observedEvents.push({ id, type: event.type }),
    onWorkerState: (id, state) => stateChanges.push({ id, state }),
  };

  const report = await boost(
    host,
    "Create a.ts and b.ts in parallel",
    "DeepCoder",
    runDir,
    new AbortController().signal,
    (event) => progressLog.push(event),
    undefined,
    undefined,
    { checks: ["check-all"] },
    undefined,
    undefined,
    observer,
  );

  assert.equal(maxConcurrentSubs, 2);
  assert.ok(subToolsSeen.every((names) => names.includes("bash") && !names.includes("dispatch_workers")));
  assert.match(report, /Verification: Both files verified/);
  assert.match(report, /WorkerL0:alpha changed \["a\.ts"\]/);
  assert.match(report, /WorkerL0:beta changed \["b\.ts"\]/);

  const saved = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  const l0 = saved.rounds.find((r) => r.role === "WorkerL0");
  const alpha = saved.rounds.find((r) => r.role === "WorkerL0:alpha");
  const beta = saved.rounds.find((r) => r.role === "WorkerL0:beta");
  assert.equal(alpha.parentId, l0.id);
  assert.equal(beta.parentId, l0.id);
  assert.deepEqual(alpha.writes, ["a.ts"]);
  assert.deepEqual(beta.writes, ["b.ts"]);

  // Sessions live under join(runDir, "sessions").
  assert.equal(existsSync(join(runDir, "sessions")), true);
  assert.ok(created.every((w) => w.sessionDir === join(runDir, "sessions") && w.sessionFile?.startsWith(join(runDir, "sessions"))));

  // Live progress, observer hierarchy, and lean coordinator prompt.
  assert.ok(progressLog.some((line) => /alpha · write/.test(line)));
  assert.ok(progressLog.some((line) => /beta · write/.test(line)));
  assert.deepEqual(routes, ["DeepCoder"]);
  const subRegistrations = created.filter((w) => w.parentId === l0.id);
  assert.equal(subRegistrations.length, 2);
  assert.ok(subRegistrations.every((w) => observedEvents.some((e) => e.id === w.id && e.type === "tool_start")));
  assert.ok(subRegistrations.every((w) => stateChanges.some((s) => s.id === w.id && s.state === "done")));
  assert.deepEqual(coordinatorCapture.tools, []);
  assert.equal(coordinatorCapture.cacheRetention, "none");
  assert.equal(coordinatorCapture.disableContinuation, undefined);
  assert.doesNotMatch(coordinatorCapture.prompt, /BOOST_HOST_PROMPT/);
});

test("Boost DeepCoder dispatch_workers rejects overlapping and out-of-scope files without spawning or poisoning BoostEvidence", async (t) => {
  const cwd = isolatedProject(t);
  writeFileSync(join(cwd, "allowed1.ts"), "old1\n");
  writeFileSync(join(cwd, "allowed2.ts"), "old2\n");
  writeFileSync(join(cwd, "secret.ts"), "secret\n");
  const { host, model } = fixture(cwd);
  host.tools = [
    createReadTool(cwd),
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    if (name === "read") return { result: await host.tools[0].execute("r", args, signal) };
    writeFileSync(args.path, args.content);
    return { result: { content: [{ type: "text", text: "written" }] } };
  };

  const toolErrors = [];
  const created = [];
  let l0Turn = 0;
  model.setResponses(
    Array(12).fill((context) => {
      const role = workerRole(context);
      const last = context.messages.at(-1);
      if (last.role === "toolResult" && last.isError) toolErrors.push(last.content[0].text);
      if (role === "DeepCoderWorkerL0") {
        l0Turn++;
        if (l0Turn === 1) {
          return toolUse("dispatch_workers", {
            workers: [
              { name: "w1", task: "Edit", files: ["allowed1.ts"] },
              { name: "w2", task: "Overlap", files: ["allowed1.ts"] },
            ],
          });
        }
        if (l0Turn === 2) {
          return toolUse("dispatch_workers", {
            workers: [{ name: "w3", task: "Escape", files: ["secret.ts"] }],
          });
        }
        if (l0Turn === 3) return toolUse("write", { path: "allowed1.ts", content: "new1\n" });
        return fauxAssistantMessage("Updated allowed1.ts directly.");
      }
      if (role === "DeepCoderImprovementWorker") return fauxAssistantMessage("No further edits.");
      if (role === "DeepCoder") return fauxAssistantMessage("Verify allowed1.ts.");
      if (last.role === "user") return toolUse("read", { path: "allowed1.ts" });
      return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified","remaining":""}');
    }),
  );

  const runDir = join(cwd, "boost-scope");
  const report = await boost(
    host,
    "Update allowed files",
    "DeepCoder",
    runDir,
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    { files: ["allowed1.ts", "allowed2.ts"] },
    undefined,
    undefined,
    { onWorkerCreated: (w) => created.push(w), onWorkerEvent() {} },
  );
  assert.match(report, /Verification: Verified/);
  assert.ok(toolErrors.some((msg) => /Overlapping file assignment/.test(msg)));
  assert.ok(toolErrors.some((msg) => /outside the scope/.test(msg)));
  assert.equal(created.some((w) => w.parentId !== undefined), false);

  // Single-file scope omits dispatch_workers entirely.
  const singleFileTools = [];
  model.setResponses([
    (context) => {
      singleFileTools.push(...context.tools.map((tool) => tool.name));
      return toolUse("write", { path: "allowed1.ts", content: "single\n" });
    },
    fauxAssistantMessage("Done"),
    fauxAssistantMessage("Clean"),
    fauxAssistantMessage("Verify"),
    toolUse("read", { path: "allowed1.ts" }),
    fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"ok","remaining":""}'),
  ]);
  await boost(
    host,
    "Edit single file",
    "DeepCoder",
    join(cwd, "boost-single"),
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    { files: ["allowed1.ts"] },
  );
  assert.equal(singleFileTools.includes("dispatch_workers"), false);
});

test("Boost DeepInvestigator dispatches parallel read-only workers and blocks if verifier misses a sub-worker source", async (t) => {
  const cwd = isolatedProject(t);
  writeFileSync(join(cwd, "doc1.txt"), "fact one\n");
  writeFileSync(join(cwd, "doc2.txt"), "fact two\n");
  const { host, model } = fixture(cwd);
  host.tools = [
    createReadTool(cwd),
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    assert.equal(name, "read");
    return { result: await host.tools[0].execute("r", args, signal) };
  };

  const turns = new Map();
  const subTools = [];
  model.setResponses(
    Array(15).fill((context, options) => {
      const role = workerRole(context);
      const sid = options.sessionId;
      const turn = (turns.get(sid) ?? 0) + 1;
      turns.set(sid, turn);

      if (role === "DeepInvestigatorWorkerL0") {
        if (turn === 1) {
          return toolUse("dispatch_workers", {
            workers: [
              { name: "one", task: "Read doc1.txt" },
              { name: "two", task: "Read doc2.txt" },
            ],
          });
        }
        return fauxAssistantMessage("Synthesized doc1 and doc2.");
      }
      if (role === "DeepInvestigatorWorker") {
        subTools.push(context.tools.map((tool) => tool.name));
        const firstUser = context.messages.find((m) => m.role === "user").content;
        const target = String(firstUser).includes("doc1") ? "doc1.txt" : "doc2.txt";
        if (turn === 1) return toolUse("read", { path: target });
        return fauxAssistantMessage(`Inspected ${target}`);
      }
      if (role === "DeepInvestigatorImprovementWorker") return fauxAssistantMessage("Checked synthesis.");
      if (role === "DeepInvestigator") return fauxAssistantMessage("Recheck doc1 and doc2.");
      if (role === "Boost verifier") {
        // Deliberately inspect only doc1.txt and skip doc2.txt.
        if (turn === 1) return toolUse("read", { path: "doc1.txt" });
        return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Only checked doc1","remaining":""}');
      }
      throw new Error(`Unexpected role: ${role}`);
    }),
  );

  const result = await boost(
    host,
    "Investigate doc1 and doc2",
    "DeepInvestigator",
    join(cwd, "investigate"),
    new AbortController().signal,
    () => {},
  );
  assert.ok(subTools.length >= 2);
  assert.ok(subTools.every((names) => !names.includes("write") && !names.includes("bash")));
  assert.match(result, /^BLOCKED: Not all investigation sources were independently checked\./);
});

test("Teamwork ignores out-of-workspace read and ENOENT probes, uses leanPrompt for route, and skips empty test prep", async (t) => {
  const cwd = isolatedProject(t);
  const runDir = project(t);
  const { host, model } = fixture(cwd);
  host.getSystemPrompt = () => "TEAMWORK_HOST_PROMPT";
  const readTool = createReadTool(cwd);
  host.tools = [
    readTool,
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    if (name === "read") {
      try {
        return { result: await readTool.execute("r", args, signal) };
      } catch (error) {
        return { isError: true, result: { content: [{ type: "text", text: error.message }] } };
      }
    }
    if (name === "write") {
      writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "written" }] } };
    }
    if (name === "bash") return { result: { content: [{ type: "text", text: "ok" }] } };
    throw new Error(`Unexpected tool ${name}`);
  };

  let routeRequest;
  let planRequest;
  let summaryRequest;
  let testerDispatches = 0;
  let leadTurns = 0;
  const turns = new Map();
  model.setResponses(
    Array(25).fill((context, options) => {
      const prompt = context.systemPrompt;
      const role = workerRole(context);
      const sid = options.sessionId;
      const turn = (turns.get(sid) ?? 0) + 1;
      turns.set(sid, turn);
      const last = context.messages.at(-1);

      if (role === "teamwork") {
        routeRequest = {
          prompt,
          tools: context.tools.map((tool) => tool.name),
          cacheRetention: options.cacheRetention,
          disableContinuation: options.disableContinuation,
        };
        return fauxAssistantMessage('{"route":"general","reason":"coding"}');
      }
      if (role === "teamwork_spec_miner") return fauxAssistantMessage("Create app.ts.");
      if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
      if (role === "teamwork_orchestrator") {
        leadTurns++;
        const snapshot = {
          prompt,
          tools: context.tools.map((tool) => tool.name),
          cacheRetention: options.cacheRetention,
        };
        if (leadTurns === 1) {
          planRequest = snapshot;
          return fauxAssistantMessage('{"slices":[{"task":"Write app.ts","files":["app.ts"]}]}');
        }
        summaryRequest = snapshot;
        return fauxAssistantMessage("Delivered app.ts with verified checks.");
      }
      if (role === "teamwork_implementer") {
        if (turn === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("read", { path: "/Users/outside/.pi/agent/skills/clear-writing/SKILL.md" }),
              fauxToolCall("read", { path: "missing-probe.ts" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (turn === 2) return toolUse("write", { path: "app.ts", content: "export const ok = true;\n" });
        return fauxAssistantMessage("Implemented app.ts cleanly.");
      }
      if (role === "teamwork_test_writer") {
        if (last.role === "user") {
          testerDispatches++;
          return toolUse("bash", { command: "node -e 'process.exit(0)'" });
        }
        return fauxAssistantMessage('{"pass":true,"evidence":"checks passed"}');
      }
      if (role === "teamwork_reviewer") {
        if (turn === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("read", { path: "/Users/outside/.pi/agent/skills/clear-writing/SKILL.md" }),
              fauxToolCall("read", { path: "app.ts" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage('{"pass":true,"evidence":"verified app.ts"}');
      }
      if (role === "teamwork_challenger") {
        if (last.role === "user") return toolUse("read", { path: "app.ts" });
        return fauxAssistantMessage('{"pass":true,"evidence":"verified app.ts"}');
      }
      throw new Error(`Unexpected role: ${role}`);
    }),
  );

  const result = await teamwork(host, "[skip-interview] Create app.ts", runDir, new AbortController().signal, () => {});
  assert.match(result, /Delivered app\.ts with verified checks\./);
  assert.equal(testerDispatches, 1);
  for (const leanReq of [routeRequest, planRequest, summaryRequest]) {
    assert.deepEqual(leanReq.tools, []);
    assert.equal(leanReq.cacheRetention, "none");
    assert.doesNotMatch(leanReq.prompt, /TEAMWORK_HOST_PROMPT/);
  }
  assert.equal(routeRequest.disableContinuation, undefined);
  assert.match(routeRequest.prompt, /^Worker role: teamwork\./);
});

test("Teamwork recovers transient edit retry, preserves confirmed files across Gate 1 repair, and blocks denied out-of-scope write", async (t) => {
  // Part A: recovered edit retry + Gate 1 bash failure -> repair iteration preserves untouched product/test files.
  {
    const cwd = isolatedProject(t);
    writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(cwd, "b.ts"), "export const b = 1;\n");
    mkdirSync(join(cwd, "tests"), { recursive: true });
    writeFileSync(join(cwd, "tests", "app.test.ts"), "test\n");
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    const editTool = createEditTool(cwd);
    host.tools = [
      readTool,
      editTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    let bashRuns = 0;
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "edit") {
        try {
          return { result: await editTool.execute("e", args, signal) };
        } catch (error) {
          return { isError: true, result: { content: [{ type: "text", text: error.message }] } };
        }
      }
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      if (name === "bash") {
        bashRuns++;
        if (bashRuns === 1) return { isError: true, result: { content: [{ type: "text", text: "b.ts failed" }] } };
        return { result: { content: [{ type: "text", text: "tests green" }] } };
      }
      throw new Error(`Unexpected tool ${name}`);
    };

    const userTurns = new Map();
    const stepTurns = new Map();
    let aDispatches = 0;
    let bDispatches = 0;
    let leadCall = 0;
    model.setResponses(
      Array(40).fill((context, options) => {
        const role = workerRole(context);
        const sid = options.sessionId;
        const last = context.messages.at(-1);
        const firstUser = String(context.messages.find((m) => m.role === "user")?.content ?? "");
        const lastUser = String(context.messages.findLast((m) => m.role === "user")?.content ?? "");
        if (last.role === "user") {
          userTurns.set(sid, (userTurns.get(sid) ?? 0) + 1);
          stepTurns.set(sid, 1);
        } else {
          stepTurns.set(sid, (stepTurns.get(sid) ?? 0) + 1);
        }
        const dispatch = userTurns.get(sid);
        const step = stepTurns.get(sid);

        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Update a.ts and b.ts.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          if (leadCall === 1) {
            return fauxAssistantMessage(
              '{"slices":[{"task":"Edit a.ts","files":["a.ts"]},{"task":"Edit b.ts","files":["b.ts"]}],"testFiles":["tests/app.test.ts"]}',
            );
          }
          return fauxAssistantMessage("Delivered after repair.");
        }
        if (role === "teamwork_implementer") {
          const isA = firstUser.includes("Your milestone (wave 1): Edit a.ts");
          if (isA) {
            if (step === 1) aDispatches++;
            if (dispatch === 1) {
              // Step 1 fails edit (oldText mismatch), Step 2 recovers with valid edit.
              if (step === 1) {
                return toolUse("edit", { path: "a.ts", edits: [{ oldText: "NON_EXISTENT", newText: "x" }] });
              }
              if (step === 2) {
                return toolUse("edit", {
                  path: "a.ts",
                  edits: [{ oldText: "export const a = 1;", newText: "export const a = 2;" }],
                });
              }
              return fauxAssistantMessage("Updated a.ts after retry.");
            }
            // Repair iteration: neither edits nor re-reads a.ts.
            return fauxAssistantMessage("a.ts is already intact.");
          }
          if (step === 1) bDispatches++;
          if (dispatch === 1) {
            if (step === 1) return toolUse("write", { path: "b.ts", content: "export const b = 999;\n" });
            return fauxAssistantMessage("Wrote initial b.ts.");
          }
          if (step === 1) return toolUse("write", { path: "b.ts", content: "export const b = 2;\n" });
          return fauxAssistantMessage("Repaired b.ts.");
        }
        if (role === "teamwork_test_writer") {
          if (lastUser.includes("Prepare independent checks")) {
            if (dispatch === 1 && step === 1) {
              return toolUse("write", { path: "tests/app.test.ts", content: "assert(a === 2 && b === 2)\n" });
            }
            // On repair iteration, tester does not re-read or rewrite tests/app.test.ts.
            return fauxAssistantMessage("Independent test ready.");
          }
          if (step === 1) return toolUse("bash", { command: "npm test" });
          return bashRuns === 1
            ? fauxAssistantMessage('{"pass":false,"evidence":"npm test failed on b.ts"}')
            : fauxAssistantMessage('{"pass":true,"evidence":"npm test green"}');
        }
        if (role === "teamwork_reviewer" || role === "teamwork_challenger") {
          if (step === 1) return toolUse("read", { path: "a.ts" });
          return fauxAssistantMessage('{"pass":true,"evidence":"reviewed"}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const result = await teamwork(
      host,
      "[skip-interview] Update a.ts and b.ts",
      project(t),
      new AbortController().signal,
      () => {},
    );
    assert.match(result, /Delivered after repair\./);
    assert.equal(bashRuns, 2);
    // selectRepairSlices targets only failing b.ts on iteration 1 and skips untouched a.ts.
    assert.equal(aDispatches, 1);
    assert.equal(bDispatches, 2);
  }

  // Part B: denied out-of-scope write still blocks delivery even if the assigned file is written.
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    host.tools = [createReadTool(cwd), { name: "write", description: "Write", parameters: { type: "object", properties: {} } }];
    host.executeTool = async (name, args) => {
      if (name === "write") writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "ok" }] } };
    };
    model.setResponses([
      fauxAssistantMessage('{"route":"general"}'),
      fauxAssistantMessage("Write allowed.ts."),
      fauxAssistantMessage('{"pass":true,"findings":""}'),
      fauxAssistantMessage('{"slices":[{"task":"Write allowed.ts","files":["allowed.ts"]}]}'),
      toolUse("write", { path: "forbidden.ts", content: "escape" }),
      toolUse("write", { path: "allowed.ts", content: "ok" }),
      fauxAssistantMessage("Done"),
    ]);
    const result = await teamwork(
      host,
      "[skip-interview] Write allowed.ts",
      project(t),
      new AbortController().signal,
      () => {},
    );
    assert.match(result, /^BLOCKED: an implementation failed or provided no evidence\./);
    assert.equal(existsSync(join(cwd, "forbidden.ts")), false);
  }

  // Part C: repair-iteration stale write (a.ts V1 -> V2 -> reverted before integrated()) blocks instead of reusing V1.
  {
    const cwd = isolatedProject(t);
    const aPath = join(cwd, "a.ts");
    writeFileSync(aPath, "export const v = 0;\n");
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    let writeCount = 0;
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeCount++;
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      return { isError: true, result: { content: [{ type: "text", text: "gate 1 failed" }] } };
    };
    const dispatches = new Map();
    const steps = new Map();
    model.setResponses(
      Array(20).fill((context, options) => {
        const role = workerRole(context);
        const sid = options.sessionId;
        const last = context.messages.at(-1);
        if (last.role === "user") {
          dispatches.set(sid, (dispatches.get(sid) ?? 0) + 1);
          steps.set(sid, 1);
        } else {
          steps.set(sid, (steps.get(sid) ?? 0) + 1);
        }
        const dispatch = dispatches.get(sid);
        const step = steps.get(sid);
        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Update a.ts.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          return fauxAssistantMessage('{"slices":[{"task":"Update a.ts","files":["a.ts"]}]}');
        }
        if (role === "teamwork_implementer") {
          if (dispatch === 1) {
            if (step === 1) return toolUse("write", { path: "a.ts", content: "export const v = 1;\n" });
            return fauxAssistantMessage("Wrote v1.");
          }
          if (step === 1) return toolUse("write", { path: "a.ts", content: "export const v = 2;\n" });
          // Externally revert a.ts after V2 write before integrated() checks evidence.
          writeFileSync(aPath, "export const v = 1;\n");
          return fauxAssistantMessage("Wrote v2.");
        }
        if (role === "teamwork_test_writer") {
          if (step === 1) return toolUse("bash", { command: "npm test" });
          return fauxAssistantMessage('{"pass":false,"evidence":"needs v2"}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const result = await teamwork(
      host,
      "[skip-interview] Update a.ts",
      project(t),
      new AbortController().signal,
      () => {},
    );
    assert.equal(writeCount, 2);
    assert.match(result, /^BLOCKED: an implementation failed or provided no evidence\./);
  }
});

test("Teamwork engineering runs multi-wave parallel slices and lets a single unrestricted slice retain bash", async (t) => {
  // Part A: multi-wave parallel slices (wave 1 concurrent, wave 2 after wave 1 with prior summaries).
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "ok" }] } };
      }
      return { result: { content: [{ type: "text", text: "pass" }] } };
    };

    let activeWave1 = 0;
    let maxWave1Concurrent = 0;
    let wave1Completed = 0;
    const wave1Barrier = Promise.withResolvers();
    let wave2Prompt = "";
    let wave2SawWave1Done = false;
    let wave1HasMail = false;
    let wave2HasMail = false;
    const turns = new Map();
    let leadCall = 0;

    model.setResponses(
      Array(30).fill(async (context, options) => {
        const role = workerRole(context);
        const sid = options.sessionId;
        const turn = (turns.get(sid) ?? 0) + 1;
        turns.set(sid, turn);
        const firstUser = String(context.messages.find((m) => m.role === "user")?.content ?? "");

        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Split leaves and entrypoint.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          if (leadCall === 1) {
            return fauxAssistantMessage(
              JSON.stringify({
                slices: [
                  { task: "Build leafA", files: ["leafA.ts"], wave: 1 },
                  { task: "Build leafB", files: ["leafB.ts"], wave: 1 },
                  { task: "Wire index", files: ["index.ts"], wave: 2 },
                ],
              }),
            );
          }
          return fauxAssistantMessage("Multi-wave delivery complete.");
        }
        if (role === "teamwork_implementer") {
          if (firstUser.includes("Your milestone (wave 1):")) {
            wave1HasMail ||= context.tools.some((tool) => tool.name === "send_message");
            const file = firstUser.includes("Your milestone (wave 1): Build leafA") ? "leafA.ts" : "leafB.ts";
            if (turn === 1) {
              activeWave1++;
              maxWave1Concurrent = Math.max(maxWave1Concurrent, activeWave1);
              if (maxWave1Concurrent === 2) wave1Barrier.resolve();
              await wave1Barrier.promise;
              activeWave1--;
              return toolUse("write", { path: file, content: `export const ${file[4]} = 1;\n` });
            }
            wave1Completed++;
            return fauxAssistantMessage(`Finished ${file}`);
          }
          wave2HasMail = context.tools.some((tool) => tool.name === "send_message");
          wave2Prompt = firstUser;
          wave2SawWave1Done = wave1Completed === 2;
          if (turn === 1) return toolUse("write", { path: "index.ts", content: "export * from './leafA.ts';\n" });
          return fauxAssistantMessage("Wired index.ts");
        }
        if (role === "teamwork_test_writer") {
          if (turn === 1) return toolUse("bash", { command: "node -e 'process.exit(0)'" });
          return fauxAssistantMessage('{"pass":true,"evidence":"checks ok"}');
        }
        if (role === "teamwork_reviewer" || role === "teamwork_challenger") {
          if (turn === 1) return toolUse("read", { path: "index.ts" });
          return fauxAssistantMessage('{"pass":true,"evidence":"reviewed index.ts"}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const routes = [];
    const created = [];
    const result = await teamwork(
      host,
      "[skip-interview] Build leaves and wire index",
      project(t),
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { onRoute: (r) => routes.push(r), onWorkerCreated: (w) => created.push(w), onWorkerEvent() {} },
    );

    assert.match(result, /Multi-wave delivery complete\./);
    assert.equal(maxWave1Concurrent, 2);
    assert.equal(wave2SawWave1Done, true);
    assert.equal(wave1HasMail, true);
    assert.equal(wave2HasMail, false);
    assert.match(wave2Prompt, /Prior wave outputs:/);
    assert.match(wave2Prompt, /Finished leafA\.ts/);
    assert.match(wave2Prompt, /Finished leafB\.ts/);
    assert.deepEqual(routes, ["general"]);
    assert.ok(created.some((w) => w.label?.startsWith("implementer #1")));
    assert.ok(created.some((w) => w.label?.startsWith("implementer #3")));
  }

  // Part B: single unrestricted slice (files: [] and no testFiles) retains bash access.
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "ok" }] } };
      }
      return { result: { content: [{ type: "text", text: "v22" }] } };
    };

    let implementerTools = [];
    const turns = new Map();
    let leadCall = 0;
    model.setResponses(
      Array(20).fill((context, options) => {
        const role = workerRole(context);
        const sid = options.sessionId;
        const turn = (turns.get(sid) ?? 0) + 1;
        turns.set(sid, turn);
        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Write out.ts and run check.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          if (leadCall === 1) return fauxAssistantMessage('{"slices":[{"task":"Update project","files":[]}]}');
          return fauxAssistantMessage("Single slice delivered.");
        }
        if (role === "teamwork_implementer") {
          implementerTools = context.tools.map((tool) => tool.name);
          if (turn === 1) {
            return fauxAssistantMessage(
              [fauxToolCall("write", { path: "out.ts", content: "export const x = 1;\n" }), fauxToolCall("bash", { command: "node -v" })],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("Implemented and checked.");
        }
        if (role === "teamwork_test_writer") {
          if (turn === 1) return toolUse("bash", { command: "node -v" });
          return fauxAssistantMessage('{"pass":true,"evidence":"node ok"}');
        }
        if (role === "teamwork_reviewer" || role === "teamwork_challenger") {
          if (turn === 1) return toolUse("read", { path: "out.ts" });
          return fauxAssistantMessage('{"pass":true,"evidence":"read out.ts"}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const result = await teamwork(
      host,
      "[skip-interview] Update project",
      project(t),
      new AbortController().signal,
      () => {},
    );
    assert.match(result, /Single slice delivered\./);
    assert.ok(implementerTools.includes("bash"));
  }
});

test("Swarm allowChecks grants cwd-scoped bash only to coordinator-added share/branch workspaces and rejects invalid grants", async (t) => {
  const root = project(t);
  const repo = join(root, "repo");
  const wt = join(root, "wt");
  mkdirSync(repo);
  const git = (args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repo,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  git(["init", "-q"]);
  writeFileSync(join(repo, "note.txt"), "main\n");
  git(["add", "."]);
  git(["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "init"]);
  git(["worktree", "add", "-q", "-b", "wt-branch", wt]);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  const { host, model } = fixture(repo);
  host.tools = [
    createReadTool(repo),
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
  ];
  const bashCommands = [];
  host.executeTool = async (name, args) => {
    if (name === "bash") {
      bashCommands.push(args.command);
      return { result: { content: [{ type: "text", text: "checked" }] } };
    }
    if (name === "write") {
      writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "written" }] } };
    }
    return { result: { content: [{ type: "text", text: "ok" }] } };
  };

  const toolsByRole = new Map();
  const turns = new Map();
  model.setResponses(
    Array(15).fill((context, options) => {
      const role = workerRole(context);
      toolsByRole.set(role, context.tools.map((tool) => tool.name));
      const turn = (turns.get(options.sessionId) ?? 0) + 1;
      turns.set(options.sessionId, turn);
      if (role === "builder") {
        if (turn === 1) return toolUse("bash", { command: "echo check-builder" });
        return fauxAssistantMessage("@coordinator [done] builder checked");
      }
      if (role === "checker") {
        if (turn === 1) return toolUse("bash", { command: "echo check-verifier" });
        return fauxAssistantMessage("@coordinator [done] verifier checked");
      }
      return fauxAssistantMessage("@coordinator [done] ok");
    }),
  );

  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "checks"));
  session.started();
  const signal = new AbortController().signal;
  const waitUntil = (pred) =>
    new Promise((resolve) => {
      const check = () => {
        if (!pred()) return false;
        unwatch();
        resolve();
        return true;
      };
      const unwatch = session.watch(() => check());
      check();
    });

  try {
    // Reject allowChecks on inherit and worktree.
    await assert.rejects(
      session.execute(
        "coordinator",
        "swarm_run",
        { action: "add", name: "bad-inherit", brief: "Check", allowChecks: true },
        host,
        signal,
      ),
      /isolated workspace/,
    );
    await assert.rejects(
      session.execute(
        "coordinator",
        "swarm_run",
        { action: "add", name: "bad-wt", brief: "Check", worktree: wt, allowChecks: true },
        host,
        signal,
      ),
      /isolated workspace/,
    );

    // Coordinator-added share worker with files + allowChecks gets bash + write/edit, scoped to isolated clone.
    const addedBuilder = await session.execute(
      "coordinator",
      "swarm_run",
      { action: "add", name: "builder", brief: "Edit note", workspace: "share", files: ["note.txt"], allowChecks: true },
      host,
      signal,
    );
    const builderCwd = addedBuilder.added[0].cwd;
    assert.notEqual(builderCwd, repo);
    await waitUntil(() => {
      const m = session.board.snapshot().members.find((row) => row.name === "builder");
      return m?.status === "waiting" && Boolean(m.file);
    });

    // Non-coordinator cannot grant allowChecks even on workspace: "share".
    await assert.rejects(
      session.execute(
        "builder",
        "swarm_run",
        { action: "add", name: "helper", brief: "Helper", workspace: "share", allowChecks: true },
        host,
        signal,
      ),
      /Only the coordinator may grant shell checks/,
    );

    // Coordinator-added branch verifier without files + allowChecks gets bash + read (no write/edit).
    const addedChecker = await session.execute(
      "coordinator",
      "swarm_run",
      { action: "add", name: "checker", role: "verifier", brief: "Verify", workspace: "branch", allowChecks: true },
      host,
      signal,
    );
    const checkerCwd = addedChecker.added[0].cwd;
    assert.notEqual(checkerCwd, repo);
    await waitUntil(() => {
      const m = session.board.snapshot().members.find((row) => row.name === "checker");
      return m?.status === "waiting" && Boolean(m.file);
    });

    const status = await session.execute("coordinator", "swarm_run", { action: "status" }, host, signal);
    assert.equal(status.members.find((m) => m.name === "builder").allow_checks, true);
    assert.equal(status.members.find((m) => m.name === "checker").allow_checks, true);
    assert.ok(toolsByRole.get("builder").includes("bash"));
    assert.ok(toolsByRole.get("builder").includes("write"));
    assert.ok(toolsByRole.get("checker").includes("bash"));
    assert.equal(toolsByRole.get("checker").includes("write"), false);
    assert.ok(bashCommands.some((cmd) => cmd.includes(`cd -- '${builderCwd}'`) && cmd.includes("echo check-builder")));
    assert.ok(bashCommands.some((cmd) => cmd.includes(`cd -- '${checkerCwd}'`) && cmd.includes("echo check-verifier")));
  } finally {
    await session.close();
  }

  // forbidsShell in original coordinator brief still rejects allowChecks even after action: "title" renames the swarm.
  const noShell = new Swarm(
    { sendMessage() {}, appendUsage() {}, getSettings: () => ({}) },
    newSwarm(host, "Audit repo. No shell allowed."),
  );
  try {
    await assert.rejects(
      noShell.execute(
        "coordinator",
        "swarm_run",
        { action: "add", name: "runner", brief: "Check", workspace: "share", allowChecks: true },
        host,
        signal,
      ),
      /Shell commands are forbidden/,
    );
    await noShell.execute("coordinator", "swarm_run", { action: "title", title: "Parser fix" }, host, signal);
    await assert.rejects(
      noShell.execute(
        "coordinator",
        "swarm_run",
        { action: "add", name: "runner", brief: "Check", workspace: "share", allowChecks: true },
        host,
        signal,
      ),
      /Shell commands are forbidden/,
    );
  } finally {
    await noShell.close();
  }
});

test("Swarm reports live current_tool and turns in status and clears stale parked handle on failed wake", async (t) => {
  const cwd = isolatedProject(t);
  writeFileSync(join(cwd, "note.txt"), "hello\n");
  const { host, model } = fixture(cwd);
  const readStarted = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  host.executeTool = async () => {
    readStarted.resolve();
    await releaseRead.promise;
    return { result: { content: [{ type: "text", text: "hello\n" }] } };
  };

  const signals = [];
  model.setResponses([
    (_ctx, options) => {
      signals.push(options.signal);
      return toolUse("read", { path: "note.txt" });
    },
    (_ctx, options) => {
      signals.push(options.signal);
      return toolUse("swarm_wait", { since: 1 });
    },
    (_ctx, options) => {
      signals.push(options.signal);
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "transient wake failure" });
    },
  ]);

  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "live"));
  session.started();
  const signal = new AbortController().signal;
  const waitUntil = (pred) =>
    new Promise((resolve) => {
      const check = () => {
        if (!pred()) return false;
        unwatch();
        resolve();
        return true;
      };
      const unwatch = session.watch(() => check());
      check();
    });

  try {
    await session.execute("coordinator", "swarm_run", { action: "add", name: "worker", brief: "Read note" }, host, signal);
    await readStarted.promise;

    const liveStatus = await session.execute("coordinator", "swarm_run", { action: "status" }, host, signal);
    const liveWorker = liveStatus.members.find((m) => m.name === "worker");
    assert.equal(liveWorker.status, "working");
    assert.equal(liveWorker.current_tool, "read");
    assert.equal(liveWorker.turns, 1);

    releaseRead.resolve();
    await waitUntil(() => {
      const m = session.board.snapshot().members.find((row) => row.name === "worker");
      return signals.length >= 2 && m?.status === "waiting";
    });
    const idleStatus = await session.execute("coordinator", "swarm_run", { action: "status" }, host, signal);
    assert.equal(idleStatus.members.find((m) => m.name === "worker").current_tool, undefined);

    // Wake fails -> stale parked handle must be removed without aborting the old parked signal.
    await session.execute("coordinator", "post_message", { text: "@worker retry" }, host, signal);
    await waitUntil(() => {
      const m = session.board.snapshot().members.find((row) => row.name === "worker");
      return signals.length >= 3 && m?.status === "waiting" && Boolean(m.error);
    });
    await session.execute("coordinator", "swarm_run", { action: "kill", name: "worker" }, host, signal);
    assert.equal(signals[1].aborted, false);
  } finally {
    await session.close();
  }
});

test("LiveRunRegistry masks snapshots and validates PersistedRunSummary against stateRoot, cwd, and project trust", (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const secret = "SECRET_RUN_VAL";
  const mask = redactToken(secret);
  const root = stateRoot(host);
  const runDir = join(root, "boost", "run-1");
  const sessionDir = join(runDir, "sessions");
  const sessionFile = join(sessionDir, "w1.jsonl");

  const registry = new LiveRunRegistry();
  const handle = registry.startRun({
    id: "run-1",
    toolCallId: "tc-1",
    mode: "boost",
    route: "DeepCoder",
    task: `Implement ${secret}`,
    dir: runDir,
    cwd,
    mask,
  });
  handle.observer.onWorkerCreated({
    id: "w1",
    role: "DeepCoderWorkerL0",
    label: "WorkerL0",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir,
    sessionFile,
  });
  // Newly registered workers start in waiting with no synthetic activity until started.
  assert.equal(registry.get("run-1").workers[0].state, "waiting");
  assert.equal(registry.get("run-1").workers[0].activity, undefined);
  handle.observer.onWorkerEvent("w1", { type: "started", taskSummary: `Task ${secret}` });
  handle.observer.onWorkerEvent("w1", { type: "turn_start", turn: 1 });
  handle.observer.onWorkerEvent("w1", {
    type: "usage",
    turn: 1,
    usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 0, totalTokens: 800 },
  });
  handle.observer.onWorkerEvent("w1", { type: "tool_start", tool: "read", argsSummary: `${secret}.ts` });

  const live = registry.getByToolCall("tc-1");
  assert.equal(live.task, "Implement {{REDACTED}}");
  assert.equal(live.workers[0].turns, 1);
  assert.equal(live.workers[0].toolCalls, 1);
  assert.equal(live.workers[0].usage.totalTokens, 800);
  assert.equal(live.workers[0].activity, "read {{REDACTED}}.ts");
  assert.equal(registry.serialize("run-1"), undefined);

  handle.observer.onWorkerEvent("w1", { type: "tool_end", tool: "read", isError: false });
  const persisted = handle.finish("completed", { summary: `Done ${secret}` });
  assert.equal(persisted.version, 1);
  assert.equal(persisted.status, "completed");
  assert.equal(persisted.summary, "Done {{REDACTED}}");
  assert.equal(persisted.workers[0].state, "done");
  assert.doesNotMatch(JSON.stringify(persisted), new RegExp(secret));

  // Hydration security checks on a fresh registry.
  const fresh = new LiveRunRegistry();
  assert.equal(fresh.hydrateSummary(persisted, { ...host, isProjectTrusted: () => false }, mask), undefined);
  assert.equal(fresh.hydrateSummary(persisted, { ...host, cwd: join(cwd, "other") }, mask), undefined);
  assert.equal(fresh.hydrateSummary({ ...persisted, dir: join(cwd, "escape") }, host, mask), undefined);
  assert.equal(fresh.hydrateSummary({ ...persisted, dir: "relative/run" }, host, mask), undefined);

  // Symlinked run directory inside stateRoot pointing outside stateRoot is rejected.
  const outsideTarget = project(t);
  const symRunParent = join(root, "boost");
  mkdirSync(symRunParent, { recursive: true });
  const symRunDir = join(symRunParent, "sym-run");
  symlinkSync(outsideTarget, symRunDir);
  assert.equal(
    fresh.hydrateSummary({ ...persisted, id: "run-sym", toolCallId: "tc-sym", dir: symRunDir }, host, mask),
    undefined,
  );

  // Unstarted waiting workers stay waiting (not flipped to failed) when a run fails.
  const failedRun = registry.startRun({
    id: "run-fail",
    toolCallId: "tc-fail",
    mode: "teamwork",
    route: "general",
    task: "Fail early",
    dir: join(root, "teamwork", "run-fail"),
    cwd,
    mask,
  });
  failedRun.observer.onWorkerCreated({
    id: "unstarted-tester",
    role: "teamwork_test_writer",
    label: "teamwork_test_writer",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir: join(root, "teamwork", "run-fail", "sessions"),
  });
  const failedSummary = failedRun.finish("failed", { error: "blocked" });
  assert.equal(failedSummary.workers[0].state, "waiting");

  // Worker session paths outside runDir or sessionDir are dropped on hydration.
  const withBadWorker = {
    ...persisted,
    id: "run-bad-worker",
    toolCallId: "tc-bad-worker",
    workers: [
      persisted.workers[0],
      {
        ...persisted.workers[0],
        id: "w-escape",
        sessionDir: join(cwd, "escape"),
        sessionFile: join(cwd, "escape", "x.jsonl"),
      },
      {
        ...persisted.workers[0],
        id: "w-bad-file",
        sessionFile: join(runDir, "other.jsonl"),
      },
    ],
  };
  const hydratedBad = fresh.hydrateSummary(withBadWorker, host, mask);
  assert.deepEqual(
    hydratedBad.workers.map((w) => w.id),
    ["w1"],
  );

  const hydrated = fresh.hydrateSummary(persisted, host, mask);
  assert.equal(hydrated.id, "run-1");
  assert.equal(fresh.getByToolCall("tc-1").id, "run-1");
});

test("SessionHistory enforces file, directory, symlink, hardlink confinement and fork-marker isolation", (t) => {
  const cwd = isolatedProject(t);
  const sessionsDir = join(cwd, "sessions");
  const outsideDir = join(cwd, "outside");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const mask = redactToken("SECRET_HIST");

  // Regular non-forked worker transcript.
  const regular = SessionManager.create(cwd, sessionsDir);
  regular.appendMessage({ role: "user", content: "Inspect SECRET_HIST", timestamp: 1 });
  const call = fauxToolCall("read", { path: "README.md" });
  regular.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
  regular.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: "read",
    content: [{ type: "text", text: "Body SECRET_HIST" }],
    timestamp: 2,
    isError: false,
  });
  regular.appendMessage(fauxAssistantMessage("Final summary"));

  const history = new SessionHistory(sessionsDir, mask);
  const steps = history.read({ file: regular.getSessionFile(), cwd, active: false });
  assert.deepEqual(
    steps.map((s) => s.label),
    ["Assignment", "read", "Report"],
  );
  assert.equal(steps[0].body, "Inspect {{REDACTED}}");
  assert.doesNotMatch(JSON.stringify(steps), /SECRET_HIST/);

  // Outside file, symlink, and hardlink (nlink > 1) are all rejected.
  const outsideSession = SessionManager.create(cwd, outsideDir);
  outsideSession.appendMessage({ role: "user", content: "outside", timestamp: 1 });
  const outsideFile = outsideSession.getSessionFile();
  assert.deepEqual(history.read({ file: outsideFile, cwd, active: false }), []);

  const symPath = join(sessionsDir, "sym.jsonl");
  symlinkSync(outsideFile, symPath);
  assert.deepEqual(history.read({ file: symPath, cwd, active: false }), []);

  const hardPath = join(sessionsDir, "hard.jsonl");
  linkSync(outsideFile, hardPath);
  assert.deepEqual(history.read({ file: hardPath, cwd, active: false }), []);

  // Symlinked sessions directory itself is rejected even when realpath matches on both sides.
  const symSessionsDir = join(cwd, "sym-sessions");
  symlinkSync(outsideDir, symSessionsDir);
  const symDirHistory = new SessionHistory(symSessionsDir, mask);
  assert.deepEqual(symDirHistory.read({ file: join(symSessionsDir, basename(outsideFile)), cwd, active: false }), []);

  // Forked session without marker: hidden when requireForkMarker is true (and in Swarm History), visible when false.
  const forkNoMarker = SessionManager.create(cwd, sessionsDir);
  forkNoMarker.appendMessage({ role: "user", content: "parent secret", timestamp: 1 });
  forkNoMarker.appendMessage(fauxAssistantMessage("parent answer"));
  assert.deepEqual(
    history.read({ file: forkNoMarker.getSessionFile(), cwd, active: false, fork: true, requireForkMarker: true }),
    [],
  );
  const swarmHistory = new History(sessionsDir, mask);
  assert.deepEqual(
    swarmHistory.read({ file: forkNoMarker.getSessionFile(), cwd, status: "waiting", fork: "parent.jsonl" }),
    [],
  );
  assert.equal(
    history.read({ file: forkNoMarker.getSessionFile(), cwd, active: false, fork: true, requireForkMarker: false })
      .length,
    2,
  );

  // Forked session with hive-worker-start marker reveals only entries after the marker.
  const forkMarked = SessionManager.create(cwd, sessionsDir);
  forkMarked.appendMessage({ role: "user", content: "parent private", timestamp: 1 });
  forkMarked.appendMessage(fauxAssistantMessage("parent private reply"));
  forkMarked.appendCustomEntry("hive-worker-start", forkMarked.getSessionId());
  forkMarked.appendMessage({ role: "user", content: "child task", timestamp: 2 });
  forkMarked.appendMessage(fauxAssistantMessage("child reply"));
  const markedSteps = swarmHistory.read({
    file: forkMarked.getSessionFile(),
    cwd,
    status: "waiting",
    fork: "parent.jsonl",
  });
  assert.deepEqual(
    markedSteps.map((s) => [s.label, s.body]),
    [
      ["Assignment", "child task"],
      ["Report", "child reply"],
    ],
  );
});

test("Live run widget and tool renderers cap lines, handle Path B clicks on worker rows, pass report body through, and hydrate /resume details", (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const root = stateRoot(host);
  const runDir = join(root, "teamwork", "run-ui");
  const sessionDir = join(runDir, "sessions");
  const registry = new LiveRunRegistry();
  const handle = registry.startRun({
    id: "run-ui",
    toolCallId: "tc-ui",
    mode: "teamwork",
    route: "general",
    task: "Build feature",
    dir: runDir,
    cwd,
  });
  for (let i = 1; i <= 6; i++) {
    handle.observer.onWorkerCreated({
      id: `w${i}`,
      role: "teamwork_implementer",
      label: `worker-${i}`,
      parentId: i > 1 ? "w1" : undefined,
      model: "anthropic/claude-opus",
      cwd,
      sessionDir,
    });
    if (i <= 2) handle.observer.onWorkerEvent(`w${i}`, { type: "started" });
    else handle.observer.onWorkerEvent(`w${i}`, { type: "finished", state: "waiting" });
  }

  const opened = [];
  const theme = plainTheme();
  const tui = { requestRender() {}, terminal: { rows: 30 } };
  const widget = createLiveRunWidget(registry, "run-ui", redactToken("NOOP"), (runId, workerId) =>
    opened.push({ runId, workerId }),
  )(tui, theme);
  try {
    const lines = widget.render(100);
    assert.equal(lines.length, 6);
    assert.match(lines[5], /\+2 more/);
    // Path B: press returns undefined; left click opens target.
    assert.equal(widget.handleMouse(mouseEvent("press", 1)), undefined);
    assert.deepEqual(widget.handleMouse(mouseEvent("click", 0)), { handled: true });
    assert.deepEqual(widget.handleMouse(mouseEvent("click", 1)), { handled: true });
    assert.deepEqual(widget.handleMouse(mouseEvent("click", 5)), { handled: true });
    assert.deepEqual(opened, [
      { runId: "run-ui", workerId: undefined },
      { runId: "run-ui", workerId: "w1" },
      { runId: "run-ui", workerId: undefined },
    ]);
  } finally {
    widget.dispose();
  }

  // Completed run /resume hydration via result.details.hiveRun and Path B passthrough on report body.
  const persisted = handle.finish("completed", { summary: "All done" });
  const fresh = new LiveRunRegistry();
  let silentWatchHits = 0;
  const unwatchFresh = fresh.watch(() => {
    silentWatchHits++;
  });
  const cardOpened = [];
  const renderers = createRunToolRenderers({
    registry: fresh,
    mode: "teamwork",
    getContext: () => host,
    getMask: () => redactToken("NOOP"),
    onOpen: (runId, workerId) => cardOpened.push({ runId, workerId }),
  });

  // Mismatched toolCallId on details.hiveRun is ignored and does not hydrate or open viewer.
  const mismatchedComp = renderers.renderResult(
    { content: [{ type: "text", text: "Other report" }], details: { hiveRun: persisted } },
    { expanded: false, isPartial: false },
    theme,
    { toolCallId: "tc-different", isError: false, keyHint: (_id, fallback) => fallback },
  );
  mismatchedComp.render(100);
  assert.equal(fresh.getByToolCall("tc-different"), undefined);
  assert.equal(fresh.get("run-ui"), undefined);
  assert.equal(mismatchedComp.handleMouse(mouseEvent("click", 0)), undefined);

  const resultComp = renderers.renderResult(
    { content: [{ type: "text", text: "Final report line 1\nFinal report line 2" }], details: { hiveRun: persisted } },
    { expanded: false, isPartial: false },
    theme,
    { toolCallId: "tc-ui", isError: false, keyHint: (_id, fallback) => fallback },
  );
  const resultLines = resultComp.render(100);
  assert.equal(silentWatchHits, 0);
  unwatchFresh();
  // 1 header + 4 workers + "+2 more" + blank line + 2 report lines = 9 lines.
  const reportLineIndex = resultLines.findIndex((line) => line.includes("Final report line 1"));
  assert.ok(reportLineIndex >= 6);
  assert.equal(resultComp.handleMouse(mouseEvent("press", 0)), undefined);
  assert.deepEqual(resultComp.handleMouse(mouseEvent("click", 0)), { handled: true });
  assert.deepEqual(resultComp.handleMouse(mouseEvent("click", 1)), { handled: true });
  assert.equal(resultComp.handleMouse(mouseEvent("click", reportLineIndex)), undefined);
  assert.deepEqual(cardOpened, [
    { runId: "run-ui", workerId: undefined },
    { runId: "run-ui", workerId: "w1" },
  ]);

  // renderCall also opens the hydrated run on left click.
  const callComp = renderers.renderCall({ route: "Teamwork" }, theme, { toolCallId: "tc-ui", expanded: false });
  assert.match(callComp.render(80)[0], /Teamwork/);
  assert.deepEqual(callComp.handleMouse(mouseEvent("click", 0)), { handled: true });
  assert.equal(cardOpened.length, 3);
});

test("ViewerController overlay supports single-instance retargeting, focus auto-yield, Path A click zoom, and Esc without aborting run", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const root = stateRoot(host);
  const runDir = join(root, "boost", "run-ov");
  const sessionDir = join(runDir, "sessions");
  const registry = new LiveRunRegistry();
  const handle = registry.startRun({
    id: "run-ov",
    toolCallId: "tc-ov",
    mode: "boost",
    route: "DeepCoder",
    task: "Test overlay",
    dir: runDir,
    cwd,
  });
  handle.observer.onWorkerCreated({
    id: "w1",
    role: "DeepCoderWorkerL0",
    label: "WorkerL0",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir,
  });
  handle.observer.onWorkerCreated({
    id: "w2",
    role: "DeepCoderWorker",
    label: "alpha",
    parentId: "w1",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir,
  });

  const activeRunAbort = new AbortController();
  const theme = plainTheme();
  const tui = { requestRender() {}, terminal: { rows: 30 } };
  let customCalls = 0;
  let component;
  let capturedOptions;
  let focused = true;
  let closeOverlay;

  const uiHost = {
    ...host,
    hasUI: true,
    mode: "tui",
    ui: {
      custom: (factory, options) => {
        customCalls++;
        capturedOptions = options;
        return new Promise((resolve) => {
          closeOverlay = () => {
            component?.dispose?.();
            resolve(undefined);
          };
          options?.onHandle?.({ isFocused: () => focused });
          component = factory(tui, theme, undefined, closeOverlay);
        });
      },
    },
  };

  const controller = createViewerController(registry);
  const mask = redactToken("NOOP");
  controller.open(uiHost, { runId: "run-ov" }, mask);
  assert.equal(controller.isOpen, true);
  assert.equal(customCalls, 1);
  assert.equal(capturedOptions.overlay, true);
  assert.equal(capturedOptions.blocked, undefined);

  // Second open retargets the single overlay instance instead of opening another.
  controller.open(uiHost, { runId: "run-ov", workerId: "w2" }, mask);
  assert.equal(customCalls, 1);
  const initialLines = component.render(100);
  assert.ok(initialLines.some((line) => line.includes("Trajectory · alpha")));

  // Auto-yield when a blocking Pi dialog takes focus underneath.
  focused = false;
  assert.deepEqual(component.render(100), []);
  assert.equal(component.handleMouse(mouseEvent("press", 3)), undefined);
  focused = true;
  const restoredLines = component.render(100);
  assert.ok(restoredLines.length > 0);

  // Path A left-click selects WorkerL0, double-click enters zoom.
  const screen = renderRunScreen(
    registry.get("run-ov"),
    { pane: "roster", workerId: "w2", zoom: false, follow: true, expandSteps: false, expandedSteps: new Set(), rosterScroll: 0, trajectoryScroll: 0 },
    () => [],
    (w) => w.model,
    mask,
    theme,
    100,
    30,
  );
  const w1Row = screen.hitMap.rows.findIndex((hit) => hit?.kind === "roster" && hit.workerId === "w1");
  assert.ok(w1Row >= 0);
  assert.equal(component.handleMouse(mouseEvent("press", w1Row)).handled, true);
  assert.ok(component.render(100).some((line) => line.includes("Trajectory · WorkerL0")));
  assert.equal(component.handleMouse(mouseEvent("click", w1Row, { clickCount: 2 })).handled, true);
  assert.ok(component.render(100)[0].includes("Boost › WorkerL0"));

  // First Esc exits zoom; second Esc closes overlay without aborting the active run.
  component.handleInput("\x1b");
  assert.equal(controller.isOpen, true);
  assert.ok(component.render(100).some((line) => line.includes("Roster")));
  component.handleInput("\x1b");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isOpen, false);
  assert.equal(activeRunAbort.signal.aborted, false);

  // Calling dispose() without resolving the custom() promise (Pi resetExtensionUI) un-strands active for future opens.
  controller.open(uiHost, { runId: "run-ov" }, mask);
  assert.equal(customCalls, 2);
  assert.equal(controller.isOpen, true);
  component.dispose();
  assert.equal(controller.isOpen, false);
  controller.open(uiHost, { runId: "run-ov", workerId: "w1" }, mask);
  assert.equal(customCalls, 3);
  assert.equal(controller.isOpen, true);
  controller.close();
  assert.equal(controller.isOpen, false);
});

test("register(pi) wires live widgets, hive-run persistence, /resume hydration, and Alt+W dispatch priority", async (t) => {
  const cwd = project(t);
  const agentDir = project(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  writeFileSync(join(cwd, "README.md"), "hello\n");
  const { host, model } = fixture(cwd);
  const readTool = createReadTool(cwd);
  host.mode = "tui";
  host.hasUI = true;
  host.tools = [readTool];

  const widgets = [];
  const overlayEvents = [];
  let activeOverlayClose;
  let activeOverlayLines = [];
  const theme = plainTheme();
  const tui = { requestRender() {}, terminal: { rows: 30 } };
  host.ui = {
    setWidget: (key, factory, options) => {
      widgets.push({ key, mounted: typeof factory === "function", placement: options?.placement });
    },
    custom: (factory, options) =>
      new Promise((resolve) => {
        let comp;
        const done = () => {
          comp?.dispose?.();
          activeOverlayClose = undefined;
          resolve(undefined);
        };
        activeOverlayClose = done;
        options?.onHandle?.({ isFocused: () => true });
        comp = factory(tui, theme, undefined, done);
        activeOverlayLines = comp.render(100);
        overlayEvents.push(activeOverlayLines[0] ?? "");
      }),
  };

  let inspectedDuringRun = false;
  let altWHandler;
  host.executeTool = async (_name, args, { signal }) => {
    if (!inspectedDuringRun) {
      inspectedDuringRun = true;
      assert.equal(widgets.at(-1)?.key, "hive-workers");
      assert.equal(widgets.at(-1)?.mounted, true);
      assert.equal(widgets.at(-1)?.placement, "aboveEditor");
      await altWHandler(host);
      assert.match(activeOverlayLines[0] ?? "", /Boost · DeepInvestigator · running/);
      activeOverlayClose?.();
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { result: await readTool.execute("r", args, signal) };
  };

  const readCall = toolUse("read", { path: "README.md" });
  model.setResponses([
    readCall,
    fauxAssistantMessage("Read README."),
    readCall,
    fauxAssistantMessage("Improved report."),
    fauxAssistantMessage("No risks."),
    readCall,
    fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified","remaining":""}'),
  ]);

  const commands = new Map();
  const tools = new Map();
  const hooks = new Map();
  const entries = [];
  const updates = [];
  let activeTools = [];
  let lastRequestId;
  const mockPi = {
    events: createEventBus(),
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, cmd) => commands.set(name, cmd.handler),
    registerMessageRenderer() {},
    registerShortcut: (key, def) => {
      if (key === "alt+w") altWHandler = def.handler;
    },
    getActiveTools: () => activeTools,
    setActiveTools: (names) => {
      activeTools = names;
    },
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    getSettings: () => ({}),
    appendUsage() {},
    appendEntry: (type, data) => {
      entries.push([type, data]);
      host.sessionManager.appendCustomEntry(type, data);
    },
    sendMessage: (msg) => {
      const match = /Request ID: ([a-f0-9-]+)/.exec(msg.content);
      if (match) lastRequestId = match[1];
    },
  };

  register(mockPi);
  try {
    await hooks.get("session_start")({}, host);
    await commands.get("boost")("Inspect README.md", host);
    assert.ok(lastRequestId);

    const result = await tools
      .get("boost_run")
      .execute(
        "tc-boost-1",
        { id: lastRequestId, route: "DeepInvestigator" },
        new AbortController().signal,
        (update) => updates.push(update),
        host,
      );

    assert.equal(inspectedDuringRun, true);
    assert.ok(updates.some((u) => u.details?.hiveRunId === lastRequestId));
    assert.equal(result.details?.hiveRun?.status, "completed");
    assert.equal(widgets.at(-1)?.key, "hive-workers");
    assert.equal(widgets.at(-1)?.mounted, false);
    assert.ok(entries.some(([type, data]) => type === "hive-run" && data?.id === lastRequestId));

    // Re-running session_start hydrates the persisted hive-run entry so Alt+W opens the recent run viewer.
    await hooks.get("session_start")({}, host);
    await altWHandler(host);
    assert.match(activeOverlayLines[0] ?? "", /Boost · DeepInvestigator · completed/);
    activeOverlayClose?.();
    await new Promise((resolve) => setImmediate(resolve));

    // teamwork_run also mounts/unmounts hive-workers, emits live hiveRun updates, and persists hive-run.
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    let teamworkWidgetMountedDuringRun = false;
    host.executeTool = async (name, args, { signal }) => {
      if (name === "write") {
        if (!teamworkWidgetMountedDuringRun) {
          teamworkWidgetMountedDuringRun = widgets.at(-1)?.key === "hive-workers" && widgets.at(-1)?.mounted === true;
          await altWHandler(host);
          assert.match(activeOverlayLines[0] ?? "", /Teamwork · general \[2\/2\] · running/);
          activeOverlayClose?.();
          await new Promise((resolve) => setImmediate(resolve));
        }
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      if (name === "bash") return { result: { content: [{ type: "text", text: "ok" }] } };
      return { result: await readTool.execute("r", args, signal) };
    };
    const twTurns = new Map();
    let twLead = 0;
    model.setResponses(
      Array(20).fill((context, options) => {
        const role = workerRole(context);
        const turn = (twTurns.get(options.sessionId) ?? 0) + 1;
        twTurns.set(options.sessionId, turn);
        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Create tw.txt.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          twLead++;
          return twLead === 1
            ? fauxAssistantMessage('{"slices":[{"task":"Write tw.txt","files":["tw.txt"]}]}')
            : fauxAssistantMessage("Teamwork delivered tw.txt.");
        }
        if (role === "teamwork_implementer") {
          return turn === 1 ? toolUse("write", { path: "tw.txt", content: "ok\n" }) : fauxAssistantMessage("Wrote tw.txt");
        }
        if (role === "teamwork_test_writer") {
          return turn === 1
            ? toolUse("bash", { command: "node -e 'process.exit(0)'" })
            : fauxAssistantMessage('{"pass":true,"evidence":"ok"}');
        }
        return turn === 1 ? toolUse("read", { path: "tw.txt" }) : fauxAssistantMessage('{"pass":true,"evidence":"ok"}');
      }),
    );

    const twUpdates = [];
    lastRequestId = undefined;
    await commands.get("teamwork")("[skip-interview] Create tw.txt", host);
    assert.ok(lastRequestId);
    const twResult = await tools
      .get("teamwork_run")
      .execute(
        "tc-tw-1",
        { id: lastRequestId, route: "Teamwork" },
        new AbortController().signal,
        (update) => twUpdates.push(update),
        host,
      );
    assert.equal(teamworkWidgetMountedDuringRun, true);
    assert.ok(twUpdates.some((u) => u.details?.hiveRunId === lastRequestId));
    assert.equal(twResult.details?.hiveRun?.status, "completed");
    assert.equal(widgets.at(-1)?.key, "hive-workers");
    assert.equal(widgets.at(-1)?.mounted, false);
    assert.ok(entries.some(([type, data]) => type === "hive-run" && data?.id === lastRequestId));

    // When a Swarm is active (and no Boost/Teamwork run is active), Alt+W dispatches to the Swarm board
    // and hive-swarm mounts aboveEditor and clears cleanly on /swarm stop.
    await commands.get("swarm")("Inspect board", host);
    assert.ok(widgets.some((w) => w.key === "hive-swarm" && w.mounted === true && w.placement === "aboveEditor"));
    const boardPromise = altWHandler(host);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(activeOverlayLines[0] ?? "", /Swarm board/);
    activeOverlayClose?.();
    await boardPromise;
    await commands.get("swarm")("stop", host);
    assert.equal(widgets.at(-1)?.key, "hive-swarm");
    assert.equal(widgets.at(-1)?.mounted, false);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("Worker and answer mask JSON reports structurally without corrupting escaped quotes around header tokens", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const secret = "syntheticBearerSecret9876543210";
  const rawJson = JSON.stringify({
    pass: false,
    findings: `Spec quoted "X-Auth-Token: " and Authorization: Bearer ${secret} in section 4.`,
  });

  // Raw text masking corrupts the escaped quote after X-Auth-Token: into invalid JSON.
  assert.throws(() => parse(builtin.text(rawJson)), SyntaxError);

  const fencedJson = `\`\`\`json\n${rawJson}\n\`\`\``;
  const fencedWithTrail = `\`\`\`json\n${rawJson}\n\`\`\`\n\nTrailing note with Authorization: Bearer ${secret}.`;
  const customToken = "CUSTOM_JSON_SECRET";
  const customJson = JSON.stringify({
    [`key_${customToken}`]: `Quoted "X-Auth-Token: " and ${customToken}`,
  });
  const plainProse = `Plain note with Authorization: Bearer ${secret}.`;

  model.setResponses([
    fauxAssistantMessage(rawJson),
    fauxAssistantMessage(fencedJson),
    fauxAssistantMessage(fencedWithTrail),
    fauxAssistantMessage(customJson),
    fauxAssistantMessage(plainProse),
  ]);

  const worker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "teamwork_spec_reviewer",
    instructions: "Audit specification.",
  });
  const signal = new AbortController().signal;

  // 1. Direct JSON object via Worker.ask using default builtin redactor.
  const directReport = await worker.ask("Review", [], signal);
  assert.doesNotMatch(directReport, new RegExp(secret));
  const parsedDirect = parse(directReport);
  assert.equal(parsedDirect.pass, false);
  assert.match(String(parsedDirect.findings), /X-Auth-Token:/);
  assert.doesNotMatch(String(parsedDirect.findings), new RegExp(secret));

  // 2. Single fenced JSON block via Worker.ask.
  const fencedReport = await worker.ask("Review fenced", [], signal);
  assert.doesNotMatch(fencedReport, new RegExp(secret));
  const parsedFenced = parse(fencedReport);
  assert.equal(parsedFenced.pass, false);
  assert.match(String(parsedFenced.findings), /X-Auth-Token:/);

  // 3. Leading fenced JSON block with trailing commentary via Worker.ask.
  const trailingReport = await worker.ask("Review trailing", [], signal);
  assert.doesNotMatch(trailingReport, new RegExp(secret));
  const fenceMatch = /^```json\n([\s\S]*?)\n```\n\n([\s\S]+)$/.exec(trailingReport);
  assert.ok(fenceMatch);
  const parsedLeading = parse(fenceMatch[1]);
  assert.equal(parsedLeading.pass, false);
  assert.match(String(parsedLeading.findings), /X-Auth-Token:/);
  assert.doesNotMatch(fenceMatch[2], new RegExp(secret));

  // 4. Custom text-only mask still redacts JSON keys and string values structurally.
  const textOnlyMask = {
    text: (value) => value.replaceAll(customToken, "{{REDACTED}}"),
    json: (value) => value,
  };
  const customWorker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "custom_reviewer",
    instructions: "Audit.",
    mask: textOnlyMask,
  });
  const customReport = await customWorker.ask("Review custom", [], signal);
  assert.doesNotMatch(customReport, new RegExp(customToken));
  const parsedCustom = parse(customReport);
  assert.equal(parsedCustom["key_{{REDACTED}}"], 'Quoted "X-Auth-Token: " and {{REDACTED}}');

  // 5. Non-JSON prose falls back to mask.text cleanly.
  const proseReport = await worker.ask("Summarize prose", [], signal);
  assert.doesNotMatch(proseReport, new RegExp(secret));
  assert.match(proseReport, /Plain note with Authorization:/);
});

test("Boost ignores a rejected out-of-scope bash probe once all permitted checks pass, while blocking stale, partial, empty-checks, or failed checks", async (t) => {
  // 1. End-to-end #56 repro: verifier passes all permitted checks, then hits a rejected out-of-scope wc -l probe.
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      return { result: { content: [{ type: "text", text: `${args.command} ok` }] } };
    };

    const verifierErrors = [];
    model.setResponses([
      toolUse("write", { path: "out.ts", content: "export const ok = true;\n" }),
      toolUse("bash", { command: "build" }),
      toolUse("bash", { command: "test" }),
      fauxAssistantMessage("Implemented and checked."),
      fauxAssistantMessage("No defects found."),
      fauxAssistantMessage("Verify out.ts and checks."),
      toolUse("bash", { command: "build" }),
      toolUse("bash", { command: "test" }),
      toolUse("read", { path: "out.ts" }),
      toolUse("bash", { command: "wc -l out.ts" }),
      (context) => {
        const last = context.messages.at(-1);
        if (last.role === "toolResult" && last.isError) verifierErrors.push(last.content[0].text);
        return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified all checks","remaining":""}');
      },
    ]);

    const result = await boost(
      host,
      "Create out.ts and verify",
      "DeepCoder",
      join(cwd, "boost-probe"),
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      { checks: ["build", "test"] },
    );
    assert.ok(verifierErrors.some((msg) => /Command is outside the scope/.test(msg)));
    assert.match(result, /Verification: Verified all checks/);
  }

  // 2. Direct BoostEvidence invariants: post-check edit, partial checks, empty checks, and failed permitted check still block.
  {
    const cwd = project(t);
    const makeActions = (failCmd) => [
      {
        name: "write",
        run: async ({ path, content }) => {
          writeFileSync(join(cwd, path), content);
          return "ok";
        },
      },
      {
        name: "bash",
        run: async ({ command }) => {
          if (command === failCmd || !["build", "test"].includes(command)) throw new Error("denied or failed");
          return "ok";
        },
      },
    ];
    const readAction = {
      name: "read",
      run: async ({ path }) => readFileSync(join(cwd, path), "utf8"),
    };

    // 2a. Post-check file edit invalidates passedChecks so a later rejected probe blocks.
    const postEdit = new BoostEvidence(cwd, undefined, ["build", "test"]);
    const [writeA, bashA] = postEdit.observe(makeActions());
    await writeA.run({ path: "a.ts", content: "v1\n" });
    await bashA.run({ command: "build" });
    await bashA.run({ command: "test" });
    await assert.rejects(bashA.run({ command: "wc -l a.ts" }), /denied/);
    await postEdit.observe([readAction], true)[0].run({ path: "a.ts" });
    assert.equal(postEdit.objection(true), undefined);

    await writeA.run({ path: "a.ts", content: "v2\n" });
    await assert.rejects(bashA.run({ command: "wc -l a.ts" }), /denied/);
    await postEdit.observe([readAction], true)[0].run({ path: "a.ts" });
    assert.match(postEdit.objection(true), /verification command/);

    // 2b. Partial permitted checks (only 1 of 2 passed) + rejected probe still blocks.
    const partial = new BoostEvidence(cwd, undefined, ["build", "test"]);
    const [writeB, bashB] = partial.observe(makeActions());
    await writeB.run({ path: "b.ts", content: "v1\n" });
    await bashB.run({ command: "build" });
    await assert.rejects(bashB.run({ command: "wc -l b.ts" }), /denied/);
    await partial.observe([readAction], true)[0].run({ path: "b.ts" });
    assert.match(partial.objection(true), /verification command/);

    // 2c. Empty checks + rejected bash call still blocks.
    const emptyChecks = new BoostEvidence(cwd, undefined, []);
    const [writeC] = emptyChecks.observe(makeActions());
    await writeC.run({ path: "c.ts", content: "v1\n" });
    emptyChecks.failedCall("bash", { command: "ls" });
    await emptyChecks.observe([readAction], true)[0].run({ path: "c.ts" });
    assert.match(emptyChecks.objection(true), /verification command/);

    // 2d. Permitted check that fails (even after previously passing) still blocks.
    const failedPermitted = new BoostEvidence(cwd, undefined, ["build", "test"]);
    const [writeD, bashD] = failedPermitted.observe(makeActions("test"));
    await writeD.run({ path: "d.ts", content: "v1\n" });
    await bashD.run({ command: "build" });
    await assert.rejects(bashD.run({ command: "test" }), /failed/);
    await failedPermitted.observe([readAction], true)[0].run({ path: "d.ts" });
    assert.match(failedPermitted.objection(true), /verification command/);
  }

  // 3. Early BLOCKED return still marks Coordinator and Verifier as "done" in observer state.
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    host.tools = [createReadTool(cwd)];
    model.setResponses([
      fauxAssistantMessage("Attempt"),
      fauxAssistantMessage("Improved"),
      fauxAssistantMessage("Risks"),
      fauxAssistantMessage('{"complete":false,"blocked":true,"summary":"","remaining":"Blocked by constraints"}'),
    ]);
    const created = new Map();
    const states = new Map();
    const result = await boost(
      host,
      "Check blocked state",
      "DeepInvestigator",
      join(cwd, "boost-blocked"),
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      {
        onWorkerCreated: (w) => created.set(w.label, w.id),
        onWorkerEvent() {},
        onWorkerState: (id, state) => states.set(id, state),
      },
    );
    assert.match(result, /^BLOCKED: Blocked by constraints/);
    assert.equal(states.get(created.get("Coordinator")), "done");
    assert.equal(states.get(created.get("Verifier")), "done");
  }
});

test("Teamwork prompts lead once to fix unrooted monorepo paths before launching Wave 1 implementers", async (t) => {
  const cwd = project(t);
  const agentDir = project(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  mkdirSync(join(cwd, "apps", "pkg", "src"), { recursive: true });
  mkdirSync(join(cwd, "apps", "pkg", "tests"), { recursive: true });
  writeFileSync(join(cwd, "apps", "pkg", "src", "foo.ts"), "export const x = 1;\n");

  const { host, model } = fixture(cwd);
  const readTool = createReadTool(cwd);
  host.tools = [
    readTool,
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    if (name === "read") return { result: await readTool.execute("r", args, signal) };
    if (name === "write") {
      writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "written" }] } };
    }
    return { result: { content: [{ type: "text", text: "tests passed" }] } };
  };

  let specMinerPrompt = "";
  let repairPlanPrompt = "";
  let implementersBeforeRepair = -1;
  const createdImplementers = [];
  let leadCall = 0;
  const steps = new Map();

  model.setResponses(
    Array(25).fill((context, options) => {
      const role = workerRole(context);
      const sid = options.sessionId;
      const last = context.messages.at(-1);
      const lastUser = String(context.messages.findLast((m) => m.role === "user")?.content ?? "");
      if (last.role === "user") steps.set(sid, 1);
      else steps.set(sid, (steps.get(sid) ?? 0) + 1);
      const step = steps.get(sid);

      if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
      if (role === "teamwork_spec_miner") {
        specMinerPrompt = lastUser;
        return fauxAssistantMessage("Update apps/pkg/src/foo.ts and add apps/pkg/tests/foo.test.mjs.");
      }
      if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
      if (role === "teamwork_orchestrator") {
        leadCall++;
        if (leadCall === 1) {
          // Deliberately emit unrooted package-relative paths missing the apps/pkg prefix.
          return fauxAssistantMessage(
            '{"slices":[{"task":"Update foo","files":["src/foo.ts"]}],"testFiles":["tests/foo.test.mjs"]}',
          );
        }
        if (leadCall === 2) {
          repairPlanPrompt = lastUser;
          implementersBeforeRepair = createdImplementers.length;
          return fauxAssistantMessage(
            '{"slices":[{"task":"Update foo","files":["apps/pkg/src/foo.ts"]}],"testFiles":["apps/pkg/tests/foo.test.mjs"]}',
          );
        }
        return fauxAssistantMessage("Monorepo update verified.");
      }
      if (role === "teamwork_implementer") {
        if (step === 1) return toolUse("write", { path: "apps/pkg/src/foo.ts", content: "export const x = 2;\n" });
        return fauxAssistantMessage("Updated apps/pkg/src/foo.ts.");
      }
      if (role === "teamwork_test_writer") {
        if (lastUser.includes("Prepare independent checks")) {
          if (step === 1) {
            return toolUse("write", { path: "apps/pkg/tests/foo.test.mjs", content: "export const ok = true;\n" });
          }
          return fauxAssistantMessage("Prepared apps/pkg/tests/foo.test.mjs.");
        }
        if (step === 1) return toolUse("bash", { command: "node -e 'process.exit(0)'" });
        return fauxAssistantMessage('{"pass":true,"evidence":"tests green"}');
      }
      if (role === "teamwork_reviewer" || role === "teamwork_challenger") {
        if (step === 1) return toolUse("read", { path: "apps/pkg/src/foo.ts" });
        return fauxAssistantMessage('{"pass":true,"evidence":"verified apps/pkg/src/foo.ts"}');
      }
      throw new Error(`Unexpected role: ${role}`);
    }),
  );

  const result = await teamwork(
    host,
    "[skip-interview] Update foo in apps/pkg",
    project(t),
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      onWorkerCreated: (w) => {
        if (w.role === "teamwork_implementer") createdImplementers.push(w);
      },
      onWorkerEvent() {},
    },
  );

  assert.match(result, /Monorepo update verified\./);
  assert.match(specMinerPrompt, new RegExp(`Working directory: ${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(repairPlanPrompt, /\["src","tests"\]/);
  assert.match(repairPlanPrompt, /\["apps\/"\]/);
  assert.equal(implementersBeforeRepair, 0);
  assert.equal(createdImplementers.length, 1);
  assert.equal(readFileSync(join(cwd, "apps", "pkg", "src", "foo.ts"), "utf8"), "export const x = 2;\n");
  assert.equal(existsSync(join(cwd, "apps", "pkg", "tests", "foo.test.mjs")), true);
  assert.equal(existsSync(join(cwd, "src")), false);
  assert.equal(existsSync(join(cwd, "tests")), false);
});

test("Swarm coordinator @all [done] closes the board without waking parked workers or re-waking on later reopen", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const requests = [];
  model.setResponses(
    Array(10).fill((context, options) => {
      const role = workerRole(context);
      requests.push({ role, signal: options.signal });
      return toolUse("swarm_wait", {});
    }),
  );

  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, newSwarm(host, "close"));
  session.started();
  const call = (tool, args) => session.execute("coordinator", tool, args, host, new AbortController().signal);
  const waitUntil = (pred) =>
    new Promise((resolve) => {
      const check = () => {
        if (!pred()) return false;
        unwatch();
        resolve();
        return true;
      };
      const unwatch = session.watch(() => check());
      check();
    });

  try {
    await call("swarm_run", { action: "add", name: "w", brief: "Work", tasks: ["Slice 1", "Slice 2"] });
    await waitUntil(() => {
      const workers = session.board.snapshot().members.slice(1);
      return requests.length === 2 && workers.every((m) => m.status === "waiting");
    });
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(requests[1].signal.aborted, false);

    // Non-closing @all message mentioning [done] mid-sentence must NOT complete the board.
    const nonClose = board(cwd);
    post(nonClose.state, nonClose.coordinator, "@all Please check [done] criteria");
    assert.equal(nonClose.state.completed, false);

    // Coordinator closing with leading @all [done] completes the board and does not wake parked workers.
    const receipt = await call("post_message", { text: "@all [done] The mission is complete and verified." });
    assert.equal(session.board.snapshot().completed, true);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].signal.aborted, true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(requests.length, 2);
    assert.deepEqual(
      session.board.read().posts.filter((p) => p.agent !== "coordinator"),
      [],
    );

    // Reopening the board later must not treat the closing @all [done] post as an unread mention.
    const snap = session.board.snapshot();
    for (const worker of snap.members.slice(1)) {
      assert.ok(worker.lastRead >= receipt.seq);
      assert.equal(pending(snap, worker), undefined);
    }
  } finally {
    await session.close();
  }
});

test("Teamwork clears recovered ad-hoc and masked bash probes in Gate 2, blocks unrecovered checkCommands, and keeps per-session tool lists invariant", async (t) => {
  // Part A: end-to-end Gate 2 recovery + separate test_writer vs gateRunner sessions + per-session tool-list invariance.
  {
    const cwd = project(t);
    const agentDir = project(t);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    });

    mkdirSync(join(cwd, "tests"), { recursive: true });
    writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      if (name === "bash") {
        if (String(args.command).trim() === "false") {
          return { isError: true, result: { content: [{ type: "text", text: "exit 1" }] } };
        }
        return { result: { content: [{ type: "text", text: "ok" }] } };
      }
      throw new Error(`Unexpected tool ${name}`);
    };

    const toolsBySession = new Map();
    let testWriterSessionId;
    let gateRunnerSessionId;
    const challengerErrors = [];
    const steps = new Map();
    let leadCall = 0;

    model.setResponses(
      Array(30).fill((context, options) => {
        const role = workerRole(context);
        const sid = options.sessionId;
        const toolList = JSON.stringify(context.tools.map((tool) => tool.name).sort());
        if (toolsBySession.has(sid)) {
          assert.equal(toolList, toolsBySession.get(sid), `Tool list changed mid-session for ${role} (${sid})`);
        } else {
          toolsBySession.set(sid, toolList);
        }

        const last = context.messages.at(-1);
        const lastUser = String(context.messages.findLast((m) => m.role === "user")?.content ?? "");
        if (last.role === "user") steps.set(sid, 1);
        else steps.set(sid, (steps.get(sid) ?? 0) + 1);
        const step = steps.get(sid);

        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Update app.ts and add tests/app.test.mjs.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          if (leadCall === 1) {
            return fauxAssistantMessage(
              '{"slices":[{"task":"Update app.ts","files":["app.ts"]}],"testFiles":["tests/app.test.mjs"]}',
            );
          }
          return fauxAssistantMessage("Delivered cleanly after Gate 2 recovery.");
        }
        if (role === "teamwork_implementer") {
          if (step === 1) return toolUse("write", { path: "app.ts", content: "export const v = 2;\n" });
          return fauxAssistantMessage("Updated app.ts.");
        }
        if (role === "teamwork_test_writer") {
          if (lastUser.includes("Prepare independent checks")) {
            testWriterSessionId = sid;
            assert.equal(context.tools.some((tool) => tool.name === "bash"), false);
            if (step === 1) return toolUse("write", { path: "tests/app.test.mjs", content: "export const ok = true;\n" });
            return fauxAssistantMessage("Prepared tests/app.test.mjs.");
          }
          gateRunnerSessionId = sid;
          assert.equal(context.tools.some((tool) => tool.name === "write"), false);
          assert.equal(context.tools.some((tool) => tool.name === "bash"), true);
          if (step === 1) return toolUse("bash", { command: "node --test tests/app.test.mjs" });
          return fauxAssistantMessage('{"pass":true,"evidence":"Gate 1 passed"}');
        }
        if (role === "teamwork_reviewer") {
          if (step === 1) return toolUse("read", { path: "app.ts" });
          return fauxAssistantMessage('{"pass":true,"evidence":"Reviewed app.ts"}');
        }
        if (role === "teamwork_challenger") {
          if (last.role === "toolResult" && last.isError) challengerErrors.push(last.content[0].text);
          // Step 1: masked-mutation bash probe (rejected by hostTools); Step 2: ad-hoc `false` probe; Step 3: real checkCommand.
          if (step === 1) return toolUse("bash", { command: "node -e 'const x = \"PASSWORD=syntheticFixture693\"'" });
          if (step === 2) return toolUse("bash", { command: "false" });
          if (step === 3) return toolUse("bash", { command: "node --test tests/app.test.mjs" });
          return fauxAssistantMessage('{"pass":true,"evidence":"Recovered probes and verified tests"}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const result = await teamwork(
      host,
      "[skip-interview] Update app.ts with tests",
      project(t),
      new AbortController().signal,
      () => {},
    );
    assert.match(result, /Delivered cleanly after Gate 2 recovery\./);
    assert.ok(testWriterSessionId && gateRunnerSessionId);
    assert.notEqual(testWriterSessionId, gateRunnerSessionId);
    assert.ok(challengerErrors.some((msg) => /Cannot use a masked value in a mutation/.test(msg)));
    assert.ok(challengerErrors.some((msg) => /exit 1/.test(msg)));
  }

  // Part B: unrecovered canonical checkCommand, masked probe with only non-check echo, and unrecovered ad-hoc false still block.
  {
    const cwd = project(t);
    const signal = new AbortController().signal;
    const makeBash = (failSet) => ({
      name: "bash",
      run: async ({ command }, _signal, masked) => {
        if (masked || failSet.has(command)) throw new Error("failed or masked");
        return "ok";
      },
    });

    // B1: failed canonical checkCommand (`pnpm test`) is NOT cleared by a different passing checkCommand.
    const e1 = new Evidence();
    const bash1 = e1.observe(makeBash(new Set(["pnpm test"])), cwd, builtin);
    await assert.rejects(bash1.run({ command: "pnpm test" }, signal, false), /failed/);
    await bash1.run({ command: "node -e 'process.exit(0)'" }, signal, false);
    assert.equal(e1.hasBlockingFailure, true);
    assert.equal(e1.hasFailedCommand, true);

    // B2: masked bash probe followed only by non-check `echo ok` still blocks.
    const e2 = new Evidence();
    const bash2 = e2.observe(makeBash(new Set()), cwd, builtin);
    await assert.rejects(bash2.run({ command: "node -e 'PASSWORD={{REDACTED}}'" }, signal, true), /masked/);
    await bash2.run({ command: "echo ok" }, signal, false);
    assert.equal(e2.hasBlockingFailure, true);

    // B3: unrecovered ad-hoc `false` probe with no subsequent passing bash still blocks.
    const e3 = new Evidence();
    const bash3 = e3.observe(makeBash(new Set(["false"])), cwd, builtin);
    await assert.rejects(bash3.run({ command: "false" }, signal, false), /failed/);
    assert.equal(e3.hasBlockingFailure, true);
  }
});

test("Swarm enforces sticky forbidsShell across swarm_start and /swarm, checks allowlist, stripped origin, and isolated clone kill cleanup", async (t) => {
  const root = project(t);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (args, cwd = repo) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  git(["init", "-q"]);
  writeFileSync(join(repo, "note.txt"), "main\n");
  git(["add", "."]);
  git(["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "init"]);

  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  // Part A: swarm_start captures forbidsShell from the user's latest message even when task omits it.
  {
    const { host } = fixture(repo);
    host.mode = "tui";
    const tools = new Map();
    const hooks = new Map();
    let activeTools = [];
    const sent = [];
    register({
      events: createEventBus(),
      on: (name, handler) => hooks.set(name, handler),
      registerTool: (tool) => tools.set(tool.name, tool),
      registerCommand() {},
      registerMessageRenderer() {},
      registerShortcut() {},
      getActiveTools: () => activeTools,
      setActiveTools: (names) => {
        activeTools = names;
      },
      getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
      getSettings: () => ({}),
      appendUsage() {},
      appendEntry: (type, data) => host.sessionManager.appendCustomEntry(type, data),
      sendMessage: (msg) => sent.push(msg),
    });
    try {
      await hooks.get("session_start")({}, host);
      await hooks.get("before_agent_start")({ messageType: "user", prompt: "Start a swarm. No shell allowed." }, host);
      host.sessionManager.appendMessage({
        role: "user",
        content: "Start a swarm. No shell allowed.",
        timestamp: Date.now(),
      });
      await tools
        .get("swarm_start")
        .execute("ss-1", { task: "Audit repository modules" }, undefined, undefined, host);
      await hooks.get("agent_settled")({ aborted: false }, host);
      const startMsg = sent.find((m) => m.customType === "hive-swarm-request");
      assert.ok(startMsg);
      await hooks.get("before_agent_start")({ messageType: "custom", message: startMsg }, host);
      await assert.rejects(
        tools
          .get("swarm_run")
          .execute(
            "sr-1",
            { action: "add", name: "runner", brief: "Check", workspace: "share", allowChecks: true },
            new AbortController().signal,
            undefined,
            host,
          ),
        /Shell commands are forbidden/,
      );
    } finally {
      await hooks.get("session_shutdown")();
    }
  }

  // Part B: checks allowlist, stripped origin, roster isolated fields, dirty clone kill warning/cleanup, and /swarm follow-up sticky forbidsShell.
  {
    const { host, model } = fixture(repo);
    host.mode = "tui";
    host.tools = [
      createReadTool(repo),
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
    ];
    const executedBash = [];
    host.executeTool = async (name, args) => {
      if (name === "bash") {
        executedBash.push(args.command);
        return { result: { content: [{ type: "text", text: "tests green" }] } };
      }
      return { result: { content: [{ type: "text", text: "ok" }] } };
    };

    let bashDescription = "";
    const toolErrors = [];
    let runnerTurns = 0;
    model.setResponses(
      Array(10).fill((context) => {
        const role = workerRole(context);
        const last = context.messages.at(-1);
        if (last.role === "toolResult" && last.isError) toolErrors.push(last.content[0].text);
        if (role === "runner") {
          bashDescription = context.tools.find((tool) => tool.name === "bash")?.description ?? "";
          runnerTurns++;
          if (runnerTurns === 1) return toolUse("bash", { command: "npm test && ls" });
          if (runnerTurns === 2) return toolUse("bash", { command: "npm test" });
          return fauxAssistantMessage("@coordinator [done] npm test passed");
        }
        return fauxAssistantMessage("@coordinator [done] ok");
      }),
    );

    const commands = new Map();
    const tools = new Map();
    const hooks = new Map();
    let activeTools = [];
    register({
      events: createEventBus(),
      on: (name, handler) => hooks.set(name, handler),
      registerTool: (tool) => tools.set(tool.name, tool),
      registerCommand: (name, cmd) => commands.set(name, cmd.handler),
      registerMessageRenderer() {},
      registerShortcut() {},
      getActiveTools: () => activeTools,
      setActiveTools: (names) => {
        activeTools = names;
      },
      getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
      getSettings: () => ({}),
      appendUsage() {},
      appendEntry: (type, data) => host.sessionManager.appendCustomEntry(type, data),
      sendMessage() {},
    });
    const signal = new AbortController().signal;
    const callRun = (params) => tools.get("swarm_run").execute("sr", params, signal, undefined, host);

    try {
      await hooks.get("session_start")({}, host);
      await commands.get("swarm")("Verify modules", host);

      await assert.rejects(
        callRun({ action: "add", name: "bad1", brief: "Check", workspace: "share", checks: ["npm test"] }),
        /checks requires allowChecks: true/,
      );
      await assert.rejects(
        callRun({ action: "add", name: "bad2", brief: "Check", workspace: "share", allowChecks: true, checks: [] }),
        /non-empty list/,
      );

      const added = JSON.parse(
        (
          await callRun({
            action: "add",
            name: "runner",
            brief: "Run checks",
            workspace: "share",
            files: ["note.txt"],
            allowChecks: true,
            checks: ["npm test"],
          })
        ).content[0].text,
      );
      const cloneCwd = added.added[0].cwd;
      const cloneRoot = dirname(cloneCwd);

      // Wait for runner to finish its 3 turns (disallowed bash -> allowed bash -> [done]).
      for (let i = 0; i < 60 && runnerTurns < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.match(bashDescription, /Allowed commands \(exact string match only/);
      assert.match(bashDescription, /"npm test"/);
      assert.ok(toolErrors.some((msg) => /outside the checks allowlist/.test(msg)));
      assert.equal(executedBash.length, 1);
      assert.match(executedBash[0], /npm test/);

      // Isolated clone must have origin stripped.
      assert.equal(git(["remote"], cloneCwd).trim(), "");

      // Status roster exposes workspace, isolated, cwd, and checks.
      const status = JSON.parse((await callRun({ action: "status" })).content[0].text);
      const runnerRow = status.members.find((m) => m.name === "runner");
      assert.equal(runnerRow.workspace, "share");
      assert.equal(runnerRow.isolated, true);
      assert.equal(runnerRow.cwd, cloneCwd);
      assert.deepEqual(runnerRow.checks, ["npm test"]);

      // Follow-up /swarm command with forbidsShell sets sticky shellForbidden on the active board.
      await commands.get("swarm")("@runner check without bash", host);
      await assert.rejects(
        callRun({ action: "add", name: "blocked", brief: "Check", workspace: "share", allowChecks: true }),
        /Shell commands are forbidden/,
      );

      // Dirtying isolated clone allows coordinator action: "diff" (masked) before kill warning & cleanup.
      const diffSecret = "syntheticDiffSecret9876543210";
      writeFileSync(join(cloneCwd, "note.txt"), `main\nAuthorization: Bearer ${diffSecret}\n`);
      writeFileSync(join(cloneCwd, "uncommitted.txt"), "dirty\n");
      const diffRes = JSON.parse((await callRun({ action: "diff", name: "runner" })).content[0].text);
      assert.equal(diffRes.name, "runner");
      assert.equal(diffRes.workspace, "share");
      assert.equal(diffRes.cwd, cloneCwd);
      assert.match(diffRes.status, /note\.txt/);
      assert.match(diffRes.diff_stat, /note\.txt/);
      assert.match(diffRes.diff, /\[REDACTED\]/);
      assert.doesNotMatch(JSON.stringify(diffRes), new RegExp(diffSecret));
      assert.match(diffRes.land_hint, /Inspect and land changes/);
      await assert.rejects(
        callRun({ action: "diff", name: "coordinator" }),
        /does not have an isolated workspace clone/,
      );

      const killed = JSON.parse((await callRun({ action: "kill", name: "runner" })).content[0].text);
      assert.equal(killed.length, 1);
      assert.match(killed[0].warning, /uncommitted changes/);
      assert.equal(existsSync(cloneRoot), false);
    } finally {
      await hooks.get("session_shutdown")();
    }
  }
});

test("Worker emits masked stream events, LiveRunRegistry strips live fields on persist, and viewer renders Turn 2+ live steps", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const secret = "STREAM_SECRET_77";
  const mask = redactToken(secret);

  let streamTurn = 0;
  const makeStream = (events, reply) => ({
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev;
    },
    result: async () => reply,
  });

  const call1 = fauxToolCall("bash", { command: `echo ${secret}` });
  const call2 = fauxToolCall("read", { path: `${secret}.ts` });
  host.modelRegistry.streamSimple = () => {
    streamTurn++;
    if (streamTurn === 1) {
      return makeStream(
        [
          { type: "text_start" },
          { type: "text_delta", delta: `Drafting with ${secret}` },
          { type: "toolcall_start", contentIndex: 0, partial: { content: [call1] } },
        ],
        fauxAssistantMessage([call1], { stopReason: "toolUse" }),
      );
    }
    if (streamTurn === 2) {
      return makeStream(
        [{ type: "thinking_delta", delta: `Thinking about ${secret}` }],
        fauxAssistantMessage([call2], { stopReason: "toolUse" }),
      );
    }
    return makeStream(
      [
        {
          type: "toolcall_delta",
          contentIndex: 0,
          delta: `{"path":"${secret}.ts","content":"a\\nb\\n"}`,
          partial: { content: [call2] },
        },
      ],
      fauxAssistantMessage("All streamed cleanly"),
    );
  };

  const registry = new LiveRunRegistry();
  const root = stateRoot(host);
  const runDir = join(root, "boost", "run-stream");
  const sessionDir = join(runDir, "sessions");
  const handle = registry.startRun({
    id: "run-stream",
    toolCallId: "tc-stream",
    mode: "boost",
    route: "DeepCoder",
    task: "Stream test",
    dir: runDir,
    cwd,
    mask,
  });

  const emitted = [];
  let worker;
  worker = new Worker({
    host,
    model: host.model,
    directory: sessionDir,
    role: "streamer",
    instructions: "Stream",
    mask,
    onEvent: (ev) => {
      emitted.push(ev);
      handle.observer.onWorkerEvent(worker.id, ev);
    },
  });
  handle.observer.onWorkerCreated({
    id: worker.id,
    role: "streamer",
    label: "streamer",
    model: "faux/faux",
    cwd,
    sessionDir,
    sessionFile: worker.session.getSessionFile(),
  });

  const actions = [
    {
      name: "bash",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      run: async (_input, _signal, _masked, _reason, onOutput) => {
        onOutput?.(`stdout ${secret}\n`);
        return "ok";
      },
    },
    {
      name: "read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      run: async () => "ok",
    },
  ];
  await worker.ask("Run stream", actions, new AbortController().signal);

  const streamEvents = emitted.filter((e) => e.type === "stream");
  assert.ok(streamEvents.some((e) => e.kind === "text" && e.text === "Drafting with {{REDACTED}}"));
  assert.ok(streamEvents.some((e) => e.kind === "tool_output" && e.tool === "bash" && e.text?.includes("{{REDACTED}}")));
  assert.ok(streamEvents.some((e) => e.kind === "thinking" && e.text === "Thinking about {{REDACTED}}"));
  assert.ok(
    streamEvents.some(
      (e) =>
        e.kind === "toolcall" &&
        e.tool === "read" &&
        e.bytes > 0 &&
        e.lines >= 2 &&
        e.text === "{{REDACTED}}.ts",
    ),
  );
  assert.doesNotMatch(JSON.stringify(emitted), new RegExp(secret));

  // Verify live snapshot renders Turn 2+ mid-turn step even when diskSteps already has Turn 1 entries.
  handle.observer.onWorkerEvent(worker.id, { type: "turn_start", turn: 4 });
  handle.observer.onWorkerEvent(worker.id, {
    type: "stream",
    kind: "toolcall",
    tool: "write",
    text: "app.ts",
    bytes: 2048,
    lines: 42,
  });
  const liveSnap = registry.get("run-stream");
  const liveWorker = liveSnap.workers[0];
  assert.equal(liveWorker.liveKind, "toolcall");
  assert.match(liveWorker.liveTool, /write app\.ts · 2\.0 KB · 42L/);
  assert.ok(typeof liveWorker.turnStartedAt === "number");

  const screen = renderRunScreen(
    liveSnap,
    {
      pane: "trajectory",
      workerId: worker.id,
      zoom: true,
      follow: true,
      expandSteps: false,
      expandedSteps: new Set(),
      rosterScroll: 0,
      trajectoryScroll: 0,
    },
    () => [{ label: "Assignment", body: "Turn 1 prompt" }, { tool: "read", label: "read", body: "Turn 1 result" }],
    (w) => w.model,
    mask,
    plainTheme(),
    100,
    30,
  );
  assert.ok(screen.lines.some((line) => line.includes("write app.ts · 2.0 KB · 42L")));
  assert.equal(screen.totalSteps, 3);

  // Persisted summary strips transient live streaming fields.
  const persisted = handle.finish("completed", { summary: "Done" });
  const savedWorker = persisted.workers[0];
  assert.equal("liveKind" in savedWorker, false);
  assert.equal("liveText" in savedWorker, false);
  assert.equal("liveTool" in savedWorker, false);
  assert.equal("turnStartedAt" in savedWorker, false);
});

test("diagnoseMaskedMutation reports field, line, and ruleId without secret leaks across Boost, Teamwork, and Swarm wrappers", async (t) => {
  const secret = "syntheticPasswordSecret987654";
  const raw = { path: "cfg.ts", content: `line1\nline2\nPASSWORD=${secret}\nline4` };
  const safe = builtin.json(raw);
  const diag = diagnoseMaskedMutation(raw, safe);
  assert.match(diag, /Cannot use a masked value in a mutation \(content line 3: /);
  assert.doesNotMatch(diag, new RegExp(secret));

  // Explicit redaction_marker and custom session_rule diagnostics also avoid leaking values.
  const markerDiag = diagnoseMaskedMutation(
    { command: "echo\n{{REDACTED}}" },
    { command: "echo\n{{REDACTED}}" },
  );
  assert.match(markerDiag, /command line 2: redaction_marker/);
  const customSecret = "CUSTOM_ORG_TOKEN_42";
  const customMask = redactToken(customSecret);
  const sessionDiag = diagnoseMaskedMutation(
    { content: `ok\n${customSecret}` },
    customMask.json({ content: `ok\n${customSecret}` }),
  );
  assert.match(sessionDiag, /content line 2: session_rule/);
  assert.doesNotMatch(sessionDiag, new RegExp(customSecret));

  // Forwarded through BoostEvidence.observe, Teamwork Evidence.observe, and Swarm allowlist wrapper.
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  host.tools = [
    createReadTool(cwd),
    {
      name: "write",
      description: "Write",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
    },
    {
      name: "bash",
      description: "Bash",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    },
  ];
  host.executeTool = async () => ({ result: { content: [{ type: "text", text: "ok" }] } });

  const signal = new AbortController().signal;
  const runMaskedWrite = async (actions) => {
    const errors = [];
    model.setResponses([
      toolUse("write", raw),
      (context) => {
        const last = context.messages.at(-1);
        if (last.role === "toolResult" && last.isError) errors.push(last.content[0].text);
        return fauxAssistantMessage("done");
      },
    ]);
    const w = new Worker({ host, model: host.model, directory: cwd, role: "w", instructions: "w" });
    await w.ask("write", actions, signal);
    return errors[0] ?? "";
  };

  const boostErr = await runMaskedWrite(new BoostEvidence(cwd).observe(hostTools(host, "write")));
  const teamErr = await runMaskedWrite(hostTools(host, "write").map((a) => new Evidence().observe(a, cwd, builtin)));
  const swarmWrapped = hostTools(host, "write").map((tool) => ({
    ...tool,
    async run(...args) {
      return tool.run(...args);
    },
  }));
  const swarmErr = await runMaskedWrite(swarmWrapped);
  for (const err of [boostErr, teamErr, swarmErr]) {
    assert.match(err, /content line 3:/);
    assert.doesNotMatch(err, new RegExp(secret));
  }
});

test("Worker shares byte-identical systemPrompt across roles, injects role header once across wakes/reopen, and gates parallel cold Turn 1 on claude-bridge", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  host.getSystemPrompt = () => "SHARED_HOST_SYSTEM_PROMPT";
  const seen = [];
  model.setResponses(
    Array(8).fill((context, options) => {
      seen.push({
        sid: options.sessionId,
        systemPrompt: context.systemPrompt,
        users: context.messages.filter((m) => m.role === "user").map(messageText),
      });
      return fauxAssistantMessage("ok");
    }),
  );

  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "ok" };
  const signal = new AbortController().signal;

  // Two distinct roles share a byte-identical systemPrompt while carrying role/instructions in messages[0].
  const wA = new Worker({ host, model: host.model, directory: cwd, role: "roleA", instructions: "Inst A" });
  const wB = new Worker({ host, model: host.model, directory: cwd, role: "roleB", instructions: "Inst B" });
  await wA.ask("Task A", [read], signal);
  await wB.ask("Task B", [read], signal);
  assert.equal(seen[0].systemPrompt, seen[1].systemPrompt);
  assert.doesNotMatch(seen[0].systemPrompt, /Worker role:/);
  assert.doesNotMatch(seen[0].systemPrompt, /Inst A/);
  assert.match(seen[0].users[0], /^Worker role: roleA\.\nInst A\n\nTask A$/);
  assert.match(seen[1].users[0], /^Worker role: roleB\.\nInst B\n\nTask B$/);

  // Wake 2 and reopened Worker({ file }) do not inject Worker role again.
  await wA.ask("Follow-up A", [read], signal);
  assert.equal(seen[2].users.length, 2);
  assert.equal(seen[2].users[1], "Follow-up A");

  const reopened = new Worker({
    host,
    model: host.model,
    directory: cwd,
    file: wA.session.getSessionFile(),
    role: "roleA",
    instructions: "Inst A",
  });
  await reopened.ask("After reopen", [read], signal);
  assert.equal(seen[3].users.length, 3);
  assert.equal(seen[3].users[2], "After reopen");

  // claude-bridge parallel cold Turn 1 warm gate: leader warms first, then subsequent wave runs concurrently.
  const cbCwd = isolatedProject(t);
  const { host: cbHost } = fixture(cbCwd);
  const cbModel = { ...cbHost.model, provider: "claude-bridge", id: "cb-warm-test" };
  let inflight = 0;
  let maxInflight = 0;
  let calls = 0;
  const releaseLeader = Promise.withResolvers();
  const warmBatchBothIn = Promise.withResolvers();
  const releaseWarmBatch = Promise.withResolvers();

  cbHost.modelRegistry.streamSimple = () => {
    calls++;
    const callNo = calls;
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    return {
      result: async () => {
        try {
          if (callNo === 1) await releaseLeader.promise;
          if (callNo >= 3) {
            if (inflight === 2) warmBatchBothIn.resolve();
            await releaseWarmBatch.promise;
          }
          return fauxAssistantMessage(`reply-${callNo}`);
        } finally {
          inflight--;
        }
      },
    };
  };

  const cold1 = new Worker({ host: cbHost, model: cbModel, directory: cbCwd, role: "w1", instructions: "One" });
  const cold2 = new Worker({ host: cbHost, model: cbModel, directory: cbCwd, role: "w2", instructions: "Two" });
  const coldRun = Promise.all([cold1.ask("T1", [read], signal), cold2.ask("T2", [read], signal)]);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls, 1, "follower waits behind cold Turn-1 leader");
  releaseLeader.resolve();
  await coldRun;
  assert.equal(calls, 2);

  // Prefix is now warm: next 2 workers enter inference concurrently without gating.
  maxInflight = 0;
  const warm1 = new Worker({ host: cbHost, model: cbModel, directory: cbCwd, role: "w3", instructions: "Three" });
  const warm2 = new Worker({ host: cbHost, model: cbModel, directory: cbCwd, role: "w4", instructions: "Four" });
  const warmRun = Promise.all([warm1.ask("T3", [read], signal), warm2.ask("T4", [read], signal)]);
  await warmBatchBothIn.promise;
  assert.equal(maxInflight, 2);
  releaseWarmBatch.resolve();
  await warmRun;
});

test("read_board omits visible, caps pages at 40KB with remaining_seqs, and supports non-advancing index mode", (t) => {
  const cwd = project(t);
  const { state, coordinator, worker } = board(cwd);
  const observer = makeMember(state, "observer", "coordinator", "local", "test", "observe", cwd, []);
  for (let i = 1; i <= 4; i++) {
    post(state, coordinator, `@all Post ${i}: ${"x".repeat(15_000)}`);
  }

  const page = readBoard(state, worker, { since: 0, limit: 20 });
  assert.equal(page.truncated, true);
  assert.ok(page.messages.length >= 1 && page.messages.length < 4);
  assert.ok(Array.isArray(page.remaining_seqs) && page.remaining_seqs.length === 4 - page.messages.length);
  assert.equal(page.last_read_seq, page.messages.at(-1).seq);
  for (const msg of page.messages) {
    assert.equal("visible" in msg, false);
  }

  // index: true returns compact summaries without advancing last_read_seq.
  const indexed = readBoard(state, observer, { since: 0, limit: 20, index: true });
  assert.equal(indexed.truncated, false);
  assert.equal(indexed.messages.length, 4);
  assert.equal(indexed.last_read_seq, 0);
  assert.equal(observer.lastRead, 0);
  for (const row of indexed.messages) {
    assert.equal("text" in row, false);
    assert.equal("visible" in row, false);
    assert.ok(row.bytes > 15_000);
    assert.match(row.preview, /^@all Post \d:/);
  }
});

test("readPage credits only visible head lines on >24KB reads and Boost bash description states exact allowlisted commands", async (t) => {
  const cwd = isolatedProject(t);
  const filePath = join(cwd, "big.txt");
  const lines = Array.from({ length: 400 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}-${"a".repeat(90)}`);
  const fullContent = lines.join("\n");
  writeFileSync(filePath, fullContent);

  const firstSpan = readPage({ path: "big.txt", offset: 1 }, fullContent, builtin);
  assert.ok(firstSpan);
  assert.equal(firstSpan.first, 1);
  assert.equal(firstSpan.truncated, true);
  assert.ok(Number.isFinite(firstSpan.last) && firstSpan.last < 400);
  assert.equal(covers([firstSpan], { first: 1, last: Infinity }, filePath), false);

  // Boost verifier rejects >24KB truncated reads immediately so it paginates cleanly instead of leaving tail gaps.
  const verifyEvidence = new BoostEvidence(cwd, builtin);
  const verifyRead = verifyEvidence.observe(
    [
      {
        name: "read",
        description: "Read",
        parameters: {},
        async run() {
          return fullContent;
        },
      },
    ],
    true,
  )[0];
  await assert.rejects(
    verifyRead.run({ path: "big.txt", offset: 1 }, new AbortController().signal),
    /exceeded the 24 KB display limit.*limit: 300/,
  );
  assert.match(verifyEvidence.instructions(true), /limit <= 300/);

  // Reading the remaining ranges completes full coverage.
  const spans = [firstSpan];
  let offset = firstSpan.last + 1;
  while (offset <= lines.length) {
    const chunk = lines.slice(offset - 1, offset - 1 + 120).join("\n");
    const nextSpan = readPage({ path: "big.txt", offset, limit: 120 }, chunk, builtin);
    assert.ok(nextSpan);
    spans.push(nextSpan);
    offset = nextSpan.last + 1;
  }
  assert.equal(covers(spans, { first: 1, last: Infinity }, filePath), true);

  // Boost bash description states exact string match and lists allowed commands.
  const { host, model } = fixture(cwd);
  host.tools = [
    createReadTool(cwd),
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
  ];
  host.executeTool = async (name, args, { signal }) => {
    if (name === "read") return { result: await host.tools[0].execute("r", args, signal) };
    if (name === "write") {
      writeFileSync(args.path, args.content);
      return { result: { content: [{ type: "text", text: "written" }] } };
    }
    return { result: { content: [{ type: "text", text: "ok" }] } };
  };
  let boostBashDescription = "";
  model.setResponses([
    (context) => {
      boostBashDescription = context.tools.find((tool) => tool.name === "bash")?.description ?? "";
      return toolUse("write", { path: "out.ts", content: "export const ok = true;\n" });
    },
    toolUse("bash", { command: "pnpm typecheck" }),
    toolUse("bash", { command: "pnpm test" }),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage("Reviewed"),
    fauxAssistantMessage("No risks"),
    toolUse("read", { path: "out.ts" }),
    fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified","remaining":""}'),
  ]);
  const report = await boost(
    host,
    "Write out.ts",
    "DeepCoder",
    join(cwd, "boost-desc"),
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    { checks: ["pnpm typecheck", "pnpm test"] },
  );
  assert.match(report, /Verification: Verified/);
  assert.match(boostBashDescription, /Allowed commands \(exact string match only/);
  assert.match(boostBashDescription, /\["pnpm typecheck","pnpm test"\]/);
});

test("BoostEvidence rejects single-check bypass and post-edit stale verification after an unapproved bash failure", async (t) => {
  const cwd = project(t);
  const makeActions = () => [
    {
      name: "write",
      run: async ({ path, content }) => {
        writeFileSync(join(cwd, path), content);
        return "ok";
      },
    },
    {
      name: "bash",
      run: async ({ command }) => {
        if (!["build", "test"].includes(command)) throw new Error("outside scope");
        return "ok";
      },
    },
  ];
  const readAction = { name: "read", run: async ({ path }) => readFileSync(join(cwd, path), "utf8") };

  // Case 1: unapproved bash failure BEFORE passing only 1 of 2 checks must still block until ALL checks pass.
  const proof1 = new BoostEvidence(cwd, undefined, ["build", "test"]);
  const [write1, bash1] = proof1.observe(makeActions());
  await write1.run({ path: "a.ts", content: "v1\n" });
  await assert.rejects(bash1.run({ command: "wc -l a.ts" }), /outside scope/);
  await bash1.run({ command: "build" });
  await proof1.observe([readAction], true)[0].run({ path: "a.ts" });
  assert.match(proof1.objection(true), /verification command/);

  await bash1.run({ command: "test" });
  await proof1.observe([readAction], true)[0].run({ path: "a.ts" });
  assert.equal(proof1.objection(true), undefined);

  // Case 2: subsequent file edit clears passedChecks; prior unapproved bash failure must block until checks rerun.
  await write1.run({ path: "a.ts", content: "v2\n" });
  await proof1.observe([readAction], true)[0].run({ path: "a.ts" });
  assert.match(proof1.objection(true), /verification command/);
});

test("Teamwork requires a real checkCommand to clear ad-hoc bash failures and passes masked calls with meta.called to onToolFailure", async (t) => {
  const cwd = isolatedProject(t);
  const signal = new AbortController().signal;

  // Part A: true and echo ok cannot clear hasAdHocBashFailure; only a real checkCommand clears it.
  const ev = new Evidence();
  const bash = ev.observe(
    {
      name: "bash",
      run: async ({ command }) => {
        if (command === "false") throw new Error("exit 1");
        return "ok";
      },
    },
    cwd,
    builtin,
  );
  await assert.rejects(bash.run({ command: "false" }, signal, false), /exit 1/);
  await bash.run({ command: "true" }, signal, false);
  await bash.run({ command: "echo ok" }, signal, false);
  assert.equal(ev.hasBlockingFailure, true);
  await bash.run({ command: "node -e 'process.exit(0)'" }, signal, false);
  assert.equal(ev.hasBlockingFailure, false);

  // Part B: Worker passes masked call.arguments and accurate meta.called for pre-call vs in-call failures.
  const secret = "FAIL_ARG_SECRET_55";
  const mask = redactToken(secret);
  const { host, model } = fixture(cwd);
  const recorded = [];
  model.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("missing_tool", { path: `${secret}.ts` }),
        fauxToolCall("write", { path: `${secret}.ts` }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done"),
  ]);
  const worker = new Worker({
    host,
    model: host.model,
    directory: cwd,
    role: "checker",
    instructions: "Check",
    mask,
    onToolFailure: (call, _err, meta) => recorded.push({ name: call.name, args: call.arguments, meta }),
  });
  const write = {
    name: "write",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    run: async () => {
      throw new Error("denied");
    },
  };
  await worker.ask("Try both", [write], signal);
  assert.deepEqual(recorded, [
    { name: "missing_tool", args: { path: "{{REDACTED}}.ts" }, meta: { called: false } },
    { name: "write", args: { path: "{{REDACTED}}.ts" }, meta: { called: true } },
  ]);
  assert.doesNotMatch(JSON.stringify(recorded), new RegExp(secret));
});

test("Viewer tool renderers call getMask() dynamically on every render", (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const root = stateRoot(host);
  const runDir = join(root, "boost", "run-mask");
  const sessionDir = join(runDir, "sessions");
  const registry = new LiveRunRegistry();
  const handle = registry.startRun({
    id: "run-mask",
    toolCallId: "tc-mask",
    mode: "boost",
    route: "DeepCoder",
    task: "Check NEW_SECRET_KEY",
    dir: runDir,
    cwd,
  });
  handle.finish("completed", { summary: "Done" });

  let activeMask = redactToken("OLD_SECRET_KEY");
  const renderers = createRunToolRenderers({
    registry,
    mode: "boost",
    getContext: () => host,
    getMask: () => activeMask,
    onOpen() {},
  });
  const theme = plainTheme();
  const callComp = renderers.renderCall({ route: "DeepCoder", task: "Check NEW_SECRET_KEY" }, theme, {
    toolCallId: "tc-mask",
    expanded: true,
  });
  const resultComp = renderers.renderResult(
    { content: [{ type: "text", text: "Output NEW_SECRET_KEY" }], details: {} },
    { expanded: true, isPartial: false },
    theme,
    { toolCallId: "tc-mask", isError: false, keyHint: (_id, fallback) => fallback },
  );

  assert.match(callComp.render(100).join("\n"), /NEW_SECRET_KEY/);
  assert.match(resultComp.render(100).join("\n"), /NEW_SECRET_KEY/);

  // Swap session mask and re-render the same component instances.
  activeMask = redactToken("NEW_SECRET_KEY");
  const callLines = callComp.render(100).join("\n");
  const resultLines = resultComp.render(100).join("\n");
  assert.doesNotMatch(callLines, /NEW_SECRET_KEY/);
  assert.match(callLines, /\{\{REDACTED\}\}/);
  assert.doesNotMatch(resultLines, /NEW_SECRET_KEY/);
  assert.match(resultLines, /Output \{\{REDACTED\}\}/);
});

test("Teamwork recovers from Turn-1 empty-session Unresponsive without forking and allows repeated recovery across dispatches", async (t) => {
  const cwd = isolatedProject(t);
  const runDir = project(t);
  const { host } = fixture(cwd);
  const created = [];
  const team = new Team(
    host,
    runDir,
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    cwd,
    undefined,
    { onWorkerCreated: (w) => created.push(w), onWorkerEvent() {} },
  );
  const lead = team.child(undefined, "teamwork_orchestrator");
  const miner = team.child(lead, "teamwork_spec_miner");
  miner.worker.options.heartbeatMs = 15;
  const initialId = miner.worker.id;

  let attempts = 0;
  host.modelRegistry.streamSimple = (_m, _ctx, options) => {
    attempts++;
    const attempt = attempts;
    return {
      result: () => {
        if (attempt === 1 || attempt === 3) {
          return new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
        }
        return Promise.resolve(fauxAssistantMessage(attempt === 2 ? "Spec v1" : "Spec v2"));
      },
    };
  };

  // Dispatch 1: Turn-1 Unresponsive on empty session creates an unforked successor.
  const first = await team.run(miner, "Draft spec", { direct: true });
  assert.equal(first, "Spec v1");
  const firstSuccessorId = miner.worker.id;
  assert.notEqual(firstSuccessorId, initialId);
  const rec1 = created.find((w) => w.id === firstSuccessorId);
  assert.equal(rec1.predecessorId, initialId);
  assert.equal(rec1.forked, false);

  // Dispatch 2 on the same member: Unresponsive recovers again with a forked successor.
  const second = await team.run(miner, "Revise spec", { direct: true });
  assert.equal(second, "Spec v2");
  const secondSuccessorId = miner.worker.id;
  assert.notEqual(secondSuccessorId, firstSuccessorId);
  const rec2 = created.find((w) => w.id === secondSuccessorId);
  assert.equal(rec2.predecessorId, firstSuccessorId);
  assert.equal(rec2.forked, true);
});

test("Viewer enforces SessionHistory stateRoot ancestor confinement, registry cross-mode and ID guards, rejected custom() safety, and overlay zoom/run navigation", async (t) => {
  const cwd = isolatedProject(t);
  const { host } = fixture(cwd);
  const root = stateRoot(host);
  const mask = redactToken("NOOP");

  // 1. SessionHistory rejects ancestor symlink pointing outside stateRoot even when sessions dir is real.
  const outsideRun = project(t);
  const outsideSessions = join(outsideRun, "sessions");
  mkdirSync(outsideSessions, { recursive: true });
  const outsideSession = SessionManager.create(cwd, outsideSessions);
  outsideSession.appendMessage({ role: "user", content: "leaked", timestamp: 1 });
  const boostRoot = join(root, "boost");
  mkdirSync(boostRoot, { recursive: true });
  const symRun = join(boostRoot, "sym-ancestor-run");
  symlinkSync(outsideRun, symRun);
  const confinedHistory = new SessionHistory(join(symRun, "sessions"), mask, boostRoot);
  assert.deepEqual(
    confinedHistory.read({ file: join(symRun, "sessions", basename(outsideSession.getSessionFile())), cwd, active: false }),
    [],
  );

  // 2. LiveRunRegistry rejects cross-mode dir and duplicate run.id with mismatched toolCallId.
  const registry = new LiveRunRegistry();
  const dir1 = join(root, "boost", "run-1");
  const dir2 = join(root, "teamwork", "run-2");
  const h1 = registry.startRun({ id: "run-1", toolCallId: "tc-1", mode: "boost", route: "DeepCoder", task: "First", dir: dir1, cwd });
  const sDir1 = join(dir1, "sessions");
  mkdirSync(sDir1, { recursive: true });
  const sm1 = SessionManager.create(cwd, sDir1);
  sm1.appendMessage({ role: "user", content: "Task line 1\nTask line 2", timestamp: 1 });
  sm1.appendMessage(fauxAssistantMessage("Step 1 body line A\nStep 1 body line B"));
  h1.observer.onWorkerCreated({
    id: "w1",
    role: "DeepCoderWorkerL0",
    label: "WorkerL0",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir: sDir1,
    sessionFile: sm1.getSessionFile(),
  });
  h1.observer.onWorkerCreated({
    id: "w2",
    role: "DeepCoderWorker",
    label: "alpha",
    parentId: "w1",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir: sDir1,
  });
  const p1 = h1.finish("completed", { summary: "First done" });

  const fresh = new LiveRunRegistry();
  assert.equal(fresh.hydrateSummary({ ...p1, mode: "teamwork" }, host, mask), undefined);
  assert.ok(fresh.hydrateSummary(p1, host, mask));
  assert.equal(fresh.hydrateSummary({ ...p1, toolCallId: "tc-other" }, host, mask), undefined);

  // 3. ViewerController.open catches rejected ctx.ui.custom promise without unhandledRejection.
  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const controller = createViewerController(registry);
  controller.open(
    {
      ...host,
      hasUI: true,
      mode: "tui",
      ui: { custom: () => Promise.reject(new Error("overlay failed")) },
    },
    { runId: "run-1" },
    mask,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isOpen, false);
  assert.equal(unhandled, false);

  // 4. Overlay click-to-expand sets follow=false, <16 rows uses effectiveZoom + [ ] switching, and < > switches runs.
  const h2 = registry.startRun({ id: "run-2", toolCallId: "tc-2", mode: "teamwork", route: "general", task: "Second", dir: dir2, cwd });
  h2.observer.onWorkerCreated({
    id: "tw1",
    role: "teamwork_implementer",
    label: "impl-1",
    model: "anthropic/claude-opus",
    cwd,
    sessionDir: join(dir2, "sessions"),
  });
  h2.finish("completed", { summary: "Second done" });

  let component;
  let rows = 30;
  const tui = {
    requestRender() {},
    get terminal() {
      return { rows };
    },
  };
  const uiHost = {
    ...host,
    hasUI: true,
    mode: "tui",
    ui: {
      custom: (factory, options) =>
        new Promise((resolve) => {
          const done = () => {
            component?.dispose?.();
            resolve(undefined);
          };
          options?.onHandle?.({ isFocused: () => true });
          component = factory(tui, plainTheme(), undefined, done);
        }),
    },
  };

  controller.open(uiHost, { runId: "run-2" }, mask);
  assert.match(component.render(100)[0], /Teamwork · general \[2\/2\]/);

  // < switches to Run 1 ([1/2]), > switches back to Run 2 ([2/2]).
  component.handleInput("<");
  assert.match(component.render(100)[0], /Boost · DeepCoder \[1\/2\]/);
  component.handleInput(">");
  assert.match(component.render(100)[0], /Teamwork · general \[2\/2\]/);
  component.handleInput("<");

  // Click step in Run 1 -> expands step AND sets follow=false (subsequent render stays pinned at top rather than jumping to bottom).
  const initialRender = component.render(100);
  const stepRow = initialRender.findIndex((line) => line.includes("Report"));
  assert.ok(stepRow >= 0);
  assert.equal(component.handleMouse(mouseEvent("press", stepRow)).handled, true);
  assert.equal(component.handleMouse(mouseEvent("click", stepRow)).handled, true);
  const expandedRender = component.render(100);
  assert.ok(expandedRender.some((line) => line.includes("Step 1 body line B")));
  // Appending more steps while follow=false keeps Step 1 visible at scroll 0 instead of jumping to the end.
  for (let i = 0; i < 15; i++) sm1.appendMessage(fauxAssistantMessage(`Extra step ${i}`));
  const afterAppend = component.render(100);
  assert.ok(afterAppend.some((line) => line.includes("Step 1 body line B")));

  // Short terminal (<16 rows) activates effectiveZoom and supports [ / ] worker switching.
  rows = 12;
  assert.match(component.render(100)[0], /Boost \[1\/2\] › WorkerL0/);
  component.handleInput("]");
  assert.match(component.render(100)[0], /Boost \[1\/2\] › alpha/);
  component.handleInput("[");
  assert.match(component.render(100)[0], /Boost \[1\/2\] › WorkerL0/);
  controller.close();
});

test("Swarm closes only on bare or mention-all [done] and showBoard supports mouse selection, expand, and Alt+W close", async (t) => {
  const cwd = isolatedProject(t);
  const { state, coordinator } = board(cwd);
  state.channels.push({ name: "dev", creator: "coordinator", topic: "", archived: false });

  // Narrow isCoordinatorDone: targeted @worker or @#channel [done] does NOT close the board.
  assert.equal(isCoordinatorDone("@writer [done] reviewed your slice"), false);
  assert.equal(isCoordinatorDone("@#dev [done] channel milestone"), false);
  assert.equal(isCoordinatorDone("[done] mission complete"), true);
  assert.equal(isCoordinatorDone("@all [done] mission complete"), true);

  post(state, coordinator, "@writer [done] reviewed your slice");
  post(state, coordinator, "@#dev [done] channel milestone");
  assert.equal(state.completed, false);
  post(state, coordinator, "[done] mission complete");
  assert.equal(state.completed, true);

  // showBoard TUI mouse click selection/expand and Alt+W close.
  const { host, model } = fixture(cwd);
  model.setResponses([toolUse("swarm_wait", {})]);
  const pointer = newSwarm(host, "Board UI");
  const session = new Swarm({ sendMessage() {}, appendUsage() {}, getSettings: () => ({}) }, pointer);
  session.started();
  const signal = new AbortController().signal;
  try {
    await session.execute("coordinator", "swarm_run", { action: "add", name: "alpha", brief: "Work" }, host, signal);
    await session.execute("coordinator", "post_message", { text: "Line 1\nLine 2\nLine 3" }, host, signal);

    let comp;
    let closed = false;
    const tui = { requestRender() {}, terminal: { rows: 30 } };
    const uiHost = {
      ...host,
      hasUI: true,
      mode: "tui",
      ui: {
        custom: (factory, options) =>
          new Promise((resolve) => {
            const done = () => {
              closed = true;
              comp?.dispose?.();
              resolve(undefined);
            };
            options?.onHandle?.({ isFocused: () => true });
            comp = factory(tui, plainTheme(), undefined, done);
            const lines = comp.render(100);
            const alphaRow = lines.findIndex((line) => line.includes("alpha"));
            assert.ok(alphaRow >= 0);
            // Click roster row selects alpha, double-click opens trace, Esc returns to board.
            assert.equal(comp.handleMouse(mouseEvent("press", alphaRow)).handled, true);
            assert.equal(comp.handleMouse(mouseEvent("click", alphaRow, { clickCount: 2 })).handled, true);
            assert.ok(comp.render(100).some((line) => line.includes("Trajectory — alpha")));
            comp.handleInput("\x1b");
            const backLines = comp.render(100);
            const postRow = backLines.findIndex((line) => line.includes("#2"));
            assert.ok(postRow >= 0);
            // Click post selects it; second click expands full multi-line body inline.
            assert.equal(comp.handleMouse(mouseEvent("press", postRow)).handled, true);
            assert.equal(comp.handleMouse(mouseEvent("click", postRow, { clickCount: 2 })).handled, true);
            assert.ok(comp.render(100).some((line) => line.includes("Line 3")));
            // Alt+W closes showBoard cleanly.
            comp.handleInput("\x1bw");
          }),
      },
    };
    await showBoard(uiHost, pointer.id, builtin, session);
    assert.equal(closed, true);
  } finally {
    await session.close();
  }
});

test("Teamwork Evidence re-reading a file updated by a parallel sibling resets read spans without poisoning invalid", async (t) => {
  const cwd = project(t);
  const sharedPath = join(cwd, "shared.ts");
  const ownedPath = join(cwd, "owned.ts");
  writeFileSync(sharedPath, "export type V1 = string;\n");
  writeFileSync(ownedPath, "export const x = 1;\n");

  const evidence = new Evidence();
  const readAction = evidence.observe(
    {
      name: "read",
      description: "Read a file",
      parameters: {},
      async run(input) {
        return readFileSync(join(cwd, String(input.path)), "utf8");
      },
    },
    cwd,
    builtin,
  );
  const writeAction = evidence.observe(
    {
      name: "write",
      description: "Write a file",
      parameters: {},
      async run(input) {
        writeFileSync(join(cwd, String(input.path)), String(input.content));
        return "ok";
      },
    },
    cwd,
    builtin,
  );

  // Worker reads sibling's file at V1 and writes its own file.
  await readAction.run({ path: "shared.ts" }, new AbortController().signal);
  await writeAction.run({ path: "owned.ts", content: "export const x = 2;\n" }, new AbortController().signal);
  assert.equal(evidence.current(), true);
  assert.equal(evidence.covered(sharedPath), true);

  // Parallel sibling modifies shared.ts to V2; worker re-reads shared.ts at V2.
  writeFileSync(sharedPath, "export type V2 = number;\nexport const extra = true;\n");
  assert.equal(evidence.covered(sharedPath), false);
  await readAction.run({ path: "shared.ts" }, new AbortController().signal);
  assert.equal(evidence.current(), true);
  assert.equal(evidence.covered(sharedPath), true);

  // A torn read (file changes mid-read) still marks evidence invalid.
  const tornEvidence = new Evidence();
  const tornRead = tornEvidence.observe(
    {
      name: "read",
      description: "Read a file",
      parameters: {},
      async run(input) {
        const content = readFileSync(join(cwd, String(input.path)), "utf8");
        writeFileSync(join(cwd, String(input.path)), `${content}// mutated mid-read\n`);
        return content;
      },
    },
    cwd,
    builtin,
  );
  await tornRead.run({ path: "shared.ts" }, new AbortController().signal);
  assert.equal(tornEvidence.current(), false);
});

test("Teamwork Evidence treats read-only shell grep/cat probes as non-blocking without weakening checkCommand or Gate 1", async (t) => {
  const { checkCommand, isReadOnlyShell } = await import("../src/teamwork/evidence.ts");
  assert.equal(
    isReadOnlyShell('cd apps/pi-claude-bridge && sed -n 1,5p package.json; grep -n "missing" package.json'),
    true,
  );
  assert.equal(checkCommand('grep -n "missing" package.json'), false);
  assert.equal(checkCommand("ls -la"), false);
  assert.equal(isReadOnlyShell("sed -i '' 's/a/b/' file.ts"), false);
  assert.equal(isReadOnlyShell("find . -exec rm {} +"), false);
  assert.equal(isReadOnlyShell("cat a.ts > b.ts"), false);
  assert.equal(isReadOnlyShell("git checkout -- ."), false);

  const cwd = project(t);
  const signal = new AbortController().signal;
  const makeBash = (failSet) => ({
    name: "bash",
    description: "Run shell",
    parameters: {},
    async run({ command }) {
      if (failSet.has(command)) throw new Error("Command exited with code 1");
      return "ok";
    },
  });

  // Gate 1: passing canonical checks followed by a 0-match read-only grep does not poison hasBlockingFailure.
  const gate1 = new Evidence();
  const grepCmd = 'cd apps/pi-claude-bridge && sed -n 1,10p package.json; grep -n "nope" package.json';
  const b1 = gate1.observe(makeBash(new Set([grepCmd])), cwd, builtin);
  await b1.run({ command: "pnpm test:unit" }, signal);
  await assert.rejects(b1.run({ command: grepCmd }, signal), /exit/);
  assert.equal(gate1.hasBlockingFailure, false);
  assert.equal(gate1.hasFailedCommand, false);

  // Gate 2: failed compound exploratory bash probe stays blocked on `ls`/`echo ok`, clears after passing checkCommand,
  // while strict Gate 1 `hasBlockingFailure` remains true until exact command re-passes.
  const gate2 = new Evidence();
  const probeCmd = 'cd apps/pi-claude-bridge && npx biome format src/index.ts | tail -4; grep -rn "nope" package.json';
  const b2 = gate2.observe(makeBash(new Set([probeCmd])), cwd, builtin);
  await assert.rejects(b2.run({ command: probeCmd }, signal), /exit/);
  assert.equal(gate2.hasBlockingAuditFailure, true);
  assert.equal(gate2.hasBlockingFailure, true);
  await b2.run({ command: "ls" }, signal);
  await b2.run({ command: "echo ok" }, signal);
  assert.equal(gate2.hasBlockingAuditFailure, true);
  await b2.run({ command: "pnpm test:unit" }, signal);
  assert.equal(gate2.hasBlockingAuditFailure, false);
  assert.equal(gate2.hasBlockingFailure, true);
});

test("hostTools appends cwd-confined pure-Node grep, find, and ls fallbacks without duplicating host tools", async (t) => {
  const cwd = project(t);
  const outside = project(t);
  mkdirSync(join(cwd, "src", "nested"), { recursive: true });
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(cwd, "src", "alpha.ts"), "export const NEEDLE = 'hello';\n");
  writeFileSync(join(cwd, "src", "nested", "beta.js"), "const needle = 'world';\n");
  writeFileSync(join(cwd, "bin.dat"), Buffer.from([0x4e, 0x45, 0x00, 0x44, 0x4c, 0x45]));
  writeFileSync(join(cwd, "huge.txt"), `${"a".repeat(520 * 1024)}\nNEEDLE\n`);
  writeFileSync(join(cwd, ".git", "config"), "NEEDLE in git\n");
  writeFileSync(join(cwd, "node_modules", "pkg", "index.js"), "NEEDLE in deps\n");
  writeFileSync(join(outside, "secret.txt"), "NEEDLE outside\n");
  symlinkSync(outside, join(cwd, "escape-link"));
  symlinkSync(join(cwd, "src"), join(cwd, "src", "loop"));

  const signal = new AbortController().signal;
  const { host } = fixture(cwd);
  const tools = hostTools(host, "read");
  assert.equal(tools[0].name, "read");
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read", "grep", "find", "ls"],
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  // grep: default skips binary, >512KB, .git, node_modules, outside symlinks, and symlink cycles.
  const regexOut = await byName.get("grep").run({ pattern: "NEEDLE" }, signal);
  assert.match(regexOut, /^src\/alpha\.ts:1: export const NEEDLE/);
  assert.doesNotMatch(regexOut, /bin\.dat|huge\.txt|\.git|node_modules|secret\.txt/);

  const ciOut = await byName.get("grep").run({ pattern: "needle", literal: true, ignoreCase: true, glob: "*.js" }, signal);
  assert.match(ciOut, /src\/nested\/beta\.js:1:/);
  assert.doesNotMatch(ciOut, /alpha\.ts/);

  const explicitDep = await byName.get("grep").run({ pattern: "NEEDLE", path: "node_modules/pkg" }, signal);
  assert.match(explicitDep, /node_modules\/pkg\/index\.js:1:/);

  await assert.rejects(byName.get("grep").run({ pattern: "[" }, signal), /Invalid regex pattern/);
  await assert.rejects(byName.get("grep").run({ pattern: "NEEDLE", path: "escape-link" }, signal), /outside this worker's workspace/);

  // find: glob matching (*, **, ?, {ts,js}) with default exclusions and confinement.
  const found = await byName.get("find").run({ pattern: "**/*.{ts,js}" }, signal);
  assert.match(found, /src\/alpha\.ts/);
  assert.match(found, /src\/nested\/beta\.js/);
  assert.doesNotMatch(found, /node_modules|secret\.txt/);
  const questionFound = await byName.get("find").run({ pattern: "bet?.js" }, signal);
  assert.match(questionFound, /src\/nested\/beta\.js/);
  await assert.rejects(byName.get("find").run({ pattern: "*", path: "../" }, signal), /outside this worker's workspace/);

  // ls: sorted entries with trailing / on dirs and symlink escape rejection.
  const listed = await byName.get("ls").run({ path: "src" }, signal);
  assert.match(listed, /alpha\.ts/);
  assert.match(listed, /nested\//);
  await assert.rejects(byName.get("ls").run({ path: "escape-link" }, signal), /outside this worker's workspace/);

  // Non-duplication: when host provides grep/find/ls, host.executeTool is used instead of fallback.
  const hostCalls = [];
  const hostWithSearch = {
    ...host,
    tools: [
      createReadTool(cwd),
      { name: "grep", description: "Host grep", parameters: { type: "object", properties: {} } },
      { name: "find", description: "Host find", parameters: { type: "object", properties: {} } },
      { name: "ls", description: "Host ls", parameters: { type: "object", properties: {} } },
    ],
    executeTool: async (name) => {
      hostCalls.push(name);
      return { result: { content: [{ type: "text", text: `host:${name}` }] } };
    },
  };
  const dedupTools = hostTools(hostWithSearch, "read");
  assert.deepEqual(
    dedupTools.map((tool) => tool.name),
    ["read", "grep", "find", "ls"],
  );
  assert.equal(await dedupTools[1].run({ pattern: "x" }, signal), "host:grep");
  assert.deepEqual(hostCalls, ["grep"]);

  // Untrusted project and hosts without read tool do not receive fallbacks.
  assert.deepEqual(
    hostTools({ ...host, isProjectTrusted: () => false }, "read").map((tool) => tool.name),
    ["read"],
  );
  assert.deepEqual(
    hostTools({ ...host, tools: [{ name: "bash", description: "Bash", parameters: {} }] }, "test").map((tool) => tool.name),
    ["bash"],
  );
});

test("Boost grants allowlisted checks to DeepCoderWorkers with race-safe BoostEvidence and fans out multi-file ImprovementWorker critics", async (t) => {
  // Part A: BoostEvidence concurrent writeEpoch and checkSeq race guards.
  {
    const cwd = project(t);
    const signal = new AbortController().signal;
    const check1Started = Promise.withResolvers();
    const releaseCheck1 = Promise.withResolvers();
    let checkCalls = 0;
    const proof = new BoostEvidence(cwd, undefined, ["build", "test"]);
    const [write, bash] = proof.observe([
      {
        name: "write",
        run: async ({ path, content }) => {
          writeFileSync(join(cwd, path), content);
          return "ok";
        },
      },
      {
        name: "bash",
        run: async ({ command }) => {
          checkCalls++;
          if (command === "build" && checkCalls === 1) {
            check1Started.resolve();
            await releaseCheck1.promise;
            return "stale build pass";
          }
          if (command === "test" && checkCalls === 3) {
            await releaseCheck1.promise;
            return "older test pass";
          }
          if (command === "test" && checkCalls === 4) {
            throw new Error("newer test failure");
          }
          return "ok";
        },
      },
    ]);
    const [read] = proof.observe([{ name: "read", run: async ({ path }) => readFileSync(join(cwd, path), "utf8") }], true);

    // 1. Stale check started before a concurrent write cannot credit passedChecks when it finishes afterward.
    await write.run({ path: "a.ts", content: "v1\n" }, signal);
    const staleBuild = bash.run({ command: "build" }, signal);
    await check1Started.promise;
    await write.run({ path: "a.ts", content: "v2\n" }, signal);
    releaseCheck1.resolve();
    await staleBuild;
    assert.equal(proof.allChecksPassed(), false);

    // 2. Older passing check finishing after a newer failing check cannot clear the newer failure.
    const slowPass = Promise.withResolvers();
    const proof2 = new BoostEvidence(cwd, undefined, ["test"]);
    let testRuns = 0;
    const [write2, bash2] = proof2.observe([
      {
        name: "write",
        run: async ({ path, content }) => {
          writeFileSync(join(cwd, path), content);
          return "ok";
        },
      },
      {
        name: "bash",
        run: async () => {
          testRuns++;
          if (testRuns === 1) {
            await slowPass.promise;
            return "older pass";
          }
          if (testRuns === 2) throw new Error("newer fail");
          return "latest pass";
        },
      },
    ]);
    await write2.run({ path: "b.ts", content: "v1\n" }, signal);
    const olderPass = bash2.run({ command: "test" }, signal);
    await assert.rejects(bash2.run({ command: "test" }, signal), /newer fail/);
    slowPass.resolve();
    await olderPass;
    await proof2.observe([{ name: "read", run: async ({ path }) => readFileSync(join(cwd, path), "utf8") }], true)[0].run(
      { path: "b.ts" },
      signal,
    );
    assert.match(proof2.objection(true), /verification command/);

    await bash2.run({ command: "test" }, signal);
    await proof2.observe([{ name: "read", run: async ({ path }) => readFileSync(join(cwd, path), "utf8") }], true)[0].run(
      { path: "b.ts" },
      signal,
    );
    assert.equal(proof2.objection(true), undefined);
    void read;
  }

  // Part B: DeepCoderWorker allowlisted bash + strict owns, scout isolation, and multi-file ImprovementWorker 2-critic fan-out.
  {
    const cwd = isolatedProject(t);
    const { host, model } = fixture(cwd);
    host.tools = [
      createReadTool(cwd),
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await host.tools[0].execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      return { result: { content: [{ type: "text", text: `ok:${args.command}` }] } };
    };

    const scoutTools = [];
    const coderTools = [];
    const criticTools = [];
    let improvementPrompt = "";
    let activeCritics = 0;
    let maxCriticConcurrent = 0;
    const criticsBarrier = Promise.withResolvers();
    const turns = new Map();

    model.setResponses(
      Array(30).fill(async (context, options) => {
        const role = workerRole(context);
        const header = workerHeader(context);
        const turn = (turns.get(options.sessionId) ?? 0) + 1;
        turns.set(options.sessionId, turn);

        if (role === "DeepCoderWorkerL0") {
          if (turn === 1) {
            return toolUse("dispatch_workers", {
              workers: [{ name: "scout", task: "Map workspace", files: [] }],
            });
          }
          if (turn === 2) {
            return toolUse("dispatch_workers", {
              workers: [
                { name: "mod-a", task: "Write a.ts and run check", files: ["a.ts"] },
                { name: "mod-b", task: "Write b.ts", files: ["b.ts"] },
              ],
            });
          }
          if (turn === 3) return toolUse("bash", { command: "npm test" });
          return fauxAssistantMessage("Orchestrated both modules and verified.");
        }
        if (role === "DeepInvestigatorWorker") {
          if (header.includes("Map workspace")) {
            scoutTools.push(context.tools.map((tool) => tool.name));
            return fauxAssistantMessage("Mapped workspace.");
          }
          criticTools.push(context.tools.map((tool) => tool.name));
          activeCritics++;
          maxCriticConcurrent = Math.max(maxCriticConcurrent, activeCritics);
          if (maxCriticConcurrent === 2) criticsBarrier.resolve();
          await criticsBarrier.promise;
          activeCritics--;
          return fauxAssistantMessage("Critic audit clean.");
        }
        if (role === "DeepCoderWorker") {
          coderTools.push(context.tools.map((tool) => tool.name));
          const isA = header.includes('["a.ts"]');
          if (turn === 1) {
            return toolUse("write", { path: isA ? "a.ts" : "b.ts", content: `export const x = ${isA ? 1 : 2};\n` });
          }
          if (isA && turn === 2) return toolUse("bash", { command: "npm test" });
          return fauxAssistantMessage(`Done ${isA ? "a.ts" : "b.ts"}`);
        }
        if (role === "DeepCoderImprovementWorker") {
          improvementPrompt = header;
          if (turn === 1) {
            return toolUse("dispatch_workers", {
              workers: [
                { name: "critic-contracts", task: "Check contracts", files: [] },
                { name: "critic-edges", task: "Check edge cases", files: [] },
              ],
            });
          }
          return fauxAssistantMessage("Both critics passed.");
        }
        if (role === "DeepCoder") return fauxAssistantMessage("Verify a.ts and b.ts.");
        if (role === "Boost verifier") {
          if (turn === 1) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }), fauxToolCall("read", { path: "b.ts" })], {
              stopReason: "toolUse",
            });
          }
          return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"Verified all","remaining":""}');
        }
        throw new Error(`Unexpected role: ${role}`);
      }),
    );

    const report = await boost(
      host,
      "Implement a.ts and b.ts",
      "DeepCoder",
      join(cwd, "boost-w4b"),
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      { checks: ["npm test"] },
    );
    assert.match(report, /Verification: Verified all/);
    assert.ok(scoutTools.length === 1 && !scoutTools[0].includes("bash") && !scoutTools[0].includes("write"));
    assert.ok(coderTools.length >= 2 && coderTools.every((names) => names.includes("bash") && names.includes("write")));
    assert.equal(maxCriticConcurrent, 2);
    assert.ok(criticTools.every((names) => !names.includes("bash") && !names.includes("write")));
    assert.match(improvementPrompt, /2 parallel read-only adversarial critics/);

    // forbidsShell / omitted checks still withhold bash from DeepCoderWorker sub-workers.
    const noBashSubTools = [];
    const noBashTurns = new Map();
    model.setResponses(
      Array(15).fill((context, options) => {
        const role = workerRole(context);
        const turn = (noBashTurns.get(options.sessionId) ?? 0) + 1;
        noBashTurns.set(options.sessionId, turn);
        if (role === "DeepCoderWorkerL0") {
          if (turn === 1) {
            return toolUse("dispatch_workers", { workers: [{ name: "sub", task: "Write c.ts", files: ["c.ts"] }] });
          }
          return fauxAssistantMessage("Done");
        }
        if (role === "DeepCoderWorker") {
          noBashSubTools.push(context.tools.map((tool) => tool.name));
          return turn === 1 ? toolUse("write", { path: "c.ts", content: "export const c = 1;\n" }) : fauxAssistantMessage("Wrote c.ts");
        }
        if (role === "DeepCoderImprovementWorker") return fauxAssistantMessage("Clean");
        if (role === "DeepCoder") return fauxAssistantMessage("Verify c.ts");
        if (turn === 1) return toolUse("read", { path: "c.ts" });
        return fauxAssistantMessage('{"complete":true,"blocked":false,"summary":"ok","remaining":""}');
      }),
    );
    const noShellReport = await boost(
      host,
      "Implement c.ts. No shell commands.",
      "DeepCoder",
      join(cwd, "boost-noshell"),
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      { checks: ["npm test"] },
    );
    assert.match(noShellReport, /Verification: ok/);
    assert.ok(noBashSubTools.length >= 1 && noBashSubTools.every((names) => !names.includes("bash")));
  }
});

test("Swarm widget, Overview mode, initialTrace click-through, and zero-token stall watchdog work end to end", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const secret = "SWARM_WIDGET_SECRET_88";
  const mask = redactToken(secret);
  const notices = [];
  const signal = new AbortController().signal;

  const w1Started = Promise.withResolvers();
  const releaseW1 = Promise.withResolvers();
  let w1Wakes = 0;
  model.setResponses(
    Array(20).fill(async (context) => {
      const role = workerRole(context);
      if (role === "w1") {
        w1Wakes++;
        if (w1Wakes === 1) {
          w1Started.resolve();
          await releaseW1.promise;
          return toolUse("swarm_wait", {});
        }
        return fauxAssistantMessage("@coordinator [done] recovered by watchdog");
      }
      return toolUse("swarm_wait", {});
    }),
  );

  const pointer = newSwarm(host, `Mission ${secret}`);
  const session = new Swarm(
    {
      sendMessage: (m) => notices.push(m.content),
      appendUsage() {},
      getSettings: () => ({}),
    },
    pointer,
    mask,
    { watchdogIntervalMs: 25, stallThresholdMs: 45 },
  );
  session.started();
  const call = (actor, tool, args) => session.execute(actor, tool, args, host, signal);

  try {
    await call("coordinator", "swarm_run", {
      action: "add",
      name: "w",
      brief: "Extra workers",
      n: 4,
    });
    for (let i = 0; i < 40; i++) {
      const extras = session.board.snapshot().members.filter((m) => m.name.startsWith("w-"));
      if (extras.length === 4 && extras.every((m) => m.status === "waiting")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await call("coordinator", "swarm_run", {
      action: "add",
      name: "w1",
      brief: "Primary worker",
    });
    await w1Started.promise;
    await call("coordinator", "post_message", { text: "@w1 [blocked] milestone note" });

    // Non-coordinator and non-isolated action: "diff" rejections.
    await assert.rejects(
      call("w1", "swarm_run", { action: "diff", name: "w1" }),
      /Only the coordinator may inspect isolated clone diffs/,
    );
    await assert.rejects(
      call("coordinator", "swarm_run", { action: "diff", name: "w1" }),
      /does not have an isolated workspace clone/,
    );

    // Part A: createSwarmWidget caps at 6 lines, prioritizes working worker w1 even though added last, masks dynamically, and handles Path B clicks.
    const opened = [];
    const tui = { requestRender() {}, terminal: { rows: 30 } };
    const widget = createSwarmWidget({
      getSwarm: () => session,
      getMask: () => mask,
      onOpen: (memberName) => opened.push(memberName),
      tui,
      theme: plainTheme(),
    });
    try {
      const lines = widget.render(100);
      assert.equal(lines.length, 6);
      assert.match(lines[0], /Swarm · Mission \{\{REDACTED\}\}/);
      assert.doesNotMatch(lines.join("\n"), new RegExp(secret));
      const w1Row = lines.findIndex((line) => line.includes("w1"));
      assert.ok(w1Row >= 1 && w1Row <= 4, "working worker w1 is prioritized into visible rows");
      assert.match(lines[5], /\+1 more/);
      assert.equal(widget.handleMouse(mouseEvent("press", w1Row)), undefined);
      assert.deepEqual(widget.handleMouse(mouseEvent("click", 0)), { handled: true });
      assert.deepEqual(widget.handleMouse(mouseEvent("click", w1Row)), { handled: true });
      assert.deepEqual(widget.handleMouse(mouseEvent("click", 5)), { handled: true });
      assert.deepEqual(opened, [undefined, "w1", undefined]);
    } finally {
      widget.dispose();
    }

    // showBoard with initialTrace opens directly on w1's Trajectory; Esc -> board -> v -> Overview -> click worker -> Trace -> Alt+W.
    let closed = false;
    const uiHost = {
      ...host,
      hasUI: true,
      mode: "tui",
      ui: {
        custom: (factory, options) =>
          new Promise((resolve) => {
            let comp;
            const done = () => {
              closed = true;
              comp?.dispose?.();
              resolve(undefined);
            };
            options?.onHandle?.({ isFocused: () => true });
            comp = factory(tui, plainTheme(), undefined, done);
            const traceLines = comp.render(100);
            assert.ok(traceLines.some((line) => line.includes("Trajectory — w1")));
            comp.handleInput("\x1b");
            assert.match(comp.render(100)[0], /Swarm board/);
            comp.handleInput("v");
            const overviewLines = comp.render(100);
            assert.ok(overviewLines.some((line) => line.includes("Overview ·")));
            assert.ok(overviewLines.some((line) => line.includes("Recent milestones")));
            const w1OverviewRow = overviewLines.findIndex((line) => line.includes("w1") && line.includes("working"));
            assert.ok(w1OverviewRow >= 0);
            assert.equal(comp.handleMouse(mouseEvent("press", w1OverviewRow)).handled, true);
            assert.equal(comp.handleMouse(mouseEvent("click", w1OverviewRow)).handled, true);
            assert.ok(comp.render(100).some((line) => line.includes("Trajectory — w1")));
            comp.handleInput("\x1b");
            assert.ok(comp.render(100).some((line) => line.includes("Overview ·")));
            comp.handleInput("\x1b");
            assert.match(comp.render(100)[0], /Swarm board/);
            comp.handleInput("v");
            assert.ok(comp.render(100).some((line) => line.includes("Overview ·")));
            comp.handleInput("v");
            assert.match(comp.render(100)[0], /Swarm board/);
            comp.handleInput("\x1bw");
          }),
      },
    };
    await showBoard(uiHost, pointer.id, mask, session, undefined, undefined, "w1");
    assert.equal(closed, true);

    // Part B: Watchdog Case A (recover orphaned working state) and Case B (single deduplicated [stall] notice).
    releaseW1.resolve();
    for (let i = 0; i < 40; i++) {
      const m = session.board.snapshot().members.find((row) => row.name === "w1");
      if (m?.status === "waiting") break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    // Force orphaned "working" status in board DB while w1 has no active local promise -> Watchdog Case A re-launches w1!
    session.board.change((s) => {
      const target = s.members.find((row) => row.name === "w1");
      target.status = "working";
    });
    for (let i = 0; i < 40 && w1Wakes < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(w1Wakes, 2);

    // Settle coordinator so Watchdog Case B fires ONCE after stallThresholdMs (deduplicated across repeated ticks).
    for (let i = 0; i < 40; i++) {
      const allIdle = session.board
        .snapshot()
        .members.filter((m) => m.name !== "coordinator")
        .every((m) => m.status === "waiting");
      if (allIdle) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    // Let coordinator receive w1's report, finish its turn without closing or dispatching, then go idle.
    session.settled(false);
    await new Promise((resolve) => setImmediate(resolve));
    session.started();
    notices.length = 0;
    session.settled(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const stallNotices = notices.filter((msg) => /\[stall\] No active workers/.test(msg));
    assert.equal(stallNotices.length, 1);

    // Closing the board stops the watchdog cleanly.
    await call("coordinator", "post_message", { text: "[done] finished" });
    assert.equal(session.board.snapshot().completed, true);
  } finally {
    releaseW1.resolve();
    await session.close();
  }
});

test("Preferences route teamwork.checks with Project > Global fallback and Teamwork engineering supports parallel research mode", async (t) => {
  // Part A: teamwork.checks -> teamwork.review -> teamwork with strict Project > Global precedence and Team role routing.
  {
    const cwd = isolatedProject(t);
    const { host } = fixture(cwd);
    const mk = (id) => ({ ...host.model, id, name: id });
    const mGlobalDefault = mk("global-default");
    const mGlobalReview = mk("global-review");
    const mGlobalChecks = mk("global-checks");
    const mProjReview = mk("proj-review");
    const mProjChecks = mk("proj-checks");
    host.scopedModels = [mGlobalDefault, mGlobalReview, mGlobalChecks, mProjReview, mProjChecks].map((model) => ({
      model,
    }));

    saveSelection(host, "Global", "teamwork", { model: mGlobalDefault });
    assert.equal(preferences(host).resolve("teamwork.checks")?.model.id, "global-default");

    saveSelection(host, "Global", "teamwork.review", { model: mGlobalReview });
    assert.equal(preferences(host).resolve("teamwork.checks")?.model.id, "global-review");

    saveSelection(host, "Global", "teamwork.checks", { model: mGlobalChecks });
    assert.equal(preferences(host).resolve("teamwork.checks")?.model.id, "global-checks");
    assert.equal(preferences(host).resolve("teamwork.review")?.model.id, "global-review");

    // Project teamwork.review overrides Global teamwork.checks when Project teamwork.checks is unset.
    saveSelection(host, "Project", "teamwork.review", { model: mProjReview });
    assert.equal(preferences(host).resolve("teamwork.checks")?.model.id, "proj-review");

    saveSelection(host, "Project", "teamwork.checks", { model: mProjChecks });
    assert.equal(preferences(host).resolve("teamwork.checks")?.model.id, "proj-checks");
    assert.equal(preferences(host).resolve("teamwork.review")?.model.id, "proj-review");

    const team = new Team(host, project(t), new AbortController().signal, () => {});
    const lead = team.child(undefined, "teamwork_orchestrator");
    const tester = team.child(lead, "teamwork_test_writer");
    const gateRunner = team.child(lead, "teamwork_test_writer", "test_runner · gate 1");
    const specReviewer = team.child(lead, "teamwork_spec_reviewer");
    const reviewer = team.child(lead, "teamwork_reviewer");
    const challenger = team.child(lead, "teamwork_challenger");
    assert.equal(tester.worker.options.model.id, "proj-checks");
    assert.equal(gateRunner.worker.options.model.id, "proj-checks");
    assert.equal(specReviewer.worker.options.model.id, "proj-review");
    assert.equal(reviewer.worker.options.model.id, "proj-review");
    assert.equal(challenger.worker.options.model.id, "proj-review");
  }

  // Part B: engineering() mode: "research" runs parallel read-only waves + Gate 2 verification + lean summary.
  {
    const cwd = isolatedProject(t);
    const runDir = project(t);
    writeFileSync(join(cwd, "auth.ts"), "export const auth = true;\n");
    writeFileSync(join(cwd, "cache.ts"), "export const cache = true;\n");
    mkdirSync(join(cwd, ".store", "pkg"), { recursive: true });
    writeFileSync(join(cwd, ".store", "pkg", "dep.js"), "export const dep = 1;\n");
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    symlinkSync(join(cwd, ".store", "pkg"), join(cwd, "node_modules", "pkg"));
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      assert.equal(name, "read");
      return { result: await readTool.execute("r", args, signal) };
    };

    let activeWave1 = 0;
    let maxWave1Concurrent = 0;
    const wave1Barrier = Promise.withResolvers();
    let wave2Prompt = "";
    const researcherTools = [];
    const gate2Tools = [];
    let summaryCapture;
    let leadCall = 0;
    const turns = new Map();

    model.setResponses(
      Array(30).fill(async (context, options) => {
        const role = workerRole(context);
        const turn = (turns.get(options.sessionId) ?? 0) + 1;
        turns.set(options.sessionId, turn);
        const firstUser = messageText(context.messages.find((m) => m.role === "user"));

        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Read-only audit of auth.ts and cache.ts.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          if (leadCall === 1) {
            return fauxAssistantMessage(
              JSON.stringify({
                mode: "research",
                slices: [
                  { task: "Audit auth", files: [], wave: 1 },
                  { task: "Audit cache", files: [], wave: 1 },
                  { task: "Synthesize", wave: 2 },
                ],
              }),
            );
          }
          summaryCapture = { tools: context.tools.map((tool) => tool.name), cacheRetention: options.cacheRetention };
          return fauxAssistantMessage("Verified research report citing auth.ts and cache.ts.");
        }
        if (role === "teamwork_implementer") {
          researcherTools.push(context.tools.map((tool) => tool.name));
          if (firstUser.includes("Your research focus (wave 1):")) {
            const target = firstUser.includes("Your research focus (wave 1): Audit auth") ? "auth.ts" : "cache.ts";
            if (turn === 1) {
              activeWave1++;
              maxWave1Concurrent = Math.max(maxWave1Concurrent, activeWave1);
              if (maxWave1Concurrent === 2) wave1Barrier.resolve();
              await wave1Barrier.promise;
              activeWave1--;
              return toolUse("read", { path: target });
            }
            if (turn === 2 && target === "cache.ts") {
              // Reading a pnpm-style symlinked dependency under node_modules must not crash research revision().
              return toolUse("read", { path: "node_modules/pkg/dep.js" });
            }
            return fauxAssistantMessage(`Evidence from ${target}`);
          }
          wave2Prompt = firstUser;
          if (turn === 1) return toolUse("grep", { pattern: "export" });
          return fauxAssistantMessage("Synthesized auth and cache findings.");
        }
        if (role === "teamwork_reviewer" || role === "teamwork_challenger") {
          gate2Tools.push(context.tools.map((tool) => tool.name));
          if (turn === 1) return toolUse("read", { path: "auth.ts" });
          return fauxAssistantMessage('{"pass":true,"evidence":"Verified auth.ts"}');
        }
        throw new Error(`Unexpected role in research mode: ${role}`);
      }),
    );

    const created = [];
    const states = new Map();
    const report = await teamwork(
      host,
      "[skip-interview] Audit auth and cache architecture",
      runDir,
      new AbortController().signal,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        onWorkerCreated: (w) => created.push(w),
        onWorkerEvent() {},
        onWorkerState: (id, state) => states.set(id, state),
      },
    );
    assert.match(report, /Verified research report citing auth\.ts and cache\.ts\./);
    assert.equal(maxWave1Concurrent, 2);
    assert.match(wave2Prompt, /Prior wave findings:/);
    assert.match(wave2Prompt, /Evidence from auth\.ts/);
    assert.ok(researcherTools.every((names) => !names.includes("write") && !names.includes("bash") && names.includes("grep") && names.includes("send_message")));
    assert.ok(gate2Tools.every((names) => !names.includes("write") && !names.includes("bash") && names.includes("read")));
    assert.equal(created.some((w) => w.role === "teamwork_test_writer"), false);
    assert.deepEqual(summaryCapture, { tools: [], cacheRetention: "none" });
    const gateResult = JSON.parse(readFileSync(join(runDir, "GATE_RESULT.md"), "utf8"));
    assert.equal(gateResult.mode, "research");
    assert.equal(gateResult.passed, true);
    assert.ok(created.every((w) => states.get(w.id) === "done"));
  }

  // Part C: "mode": "research" with non-empty files normalizes to "coding".
  {
    const cwd = isolatedProject(t);
    const runDir = project(t);
    const { host, model } = fixture(cwd);
    const readTool = createReadTool(cwd);
    host.tools = [
      readTool,
      { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
    ];
    host.executeTool = async (name, args, { signal }) => {
      if (name === "read") return { result: await readTool.execute("r", args, signal) };
      if (name === "write") {
        writeFileSync(args.path, args.content);
        return { result: { content: [{ type: "text", text: "written" }] } };
      }
      return { result: { content: [{ type: "text", text: "ok" }] } };
    };
    let leadCall = 0;
    const turns = new Map();
    model.setResponses(
      Array(20).fill((context, options) => {
        const role = workerRole(context);
        const turn = (turns.get(options.sessionId) ?? 0) + 1;
        turns.set(options.sessionId, turn);
        if (role === "teamwork") return fauxAssistantMessage('{"route":"general"}');
        if (role === "teamwork_spec_miner") return fauxAssistantMessage("Create x.ts.");
        if (role === "teamwork_spec_reviewer") return fauxAssistantMessage('{"pass":true,"findings":""}');
        if (role === "teamwork_orchestrator") {
          leadCall++;
          return leadCall === 1
            ? fauxAssistantMessage('{"mode":"research","slices":[{"task":"Write x.ts","files":["x.ts"]}]}')
            : fauxAssistantMessage("Delivered x.ts.");
        }
        if (role === "teamwork_implementer") {
          return turn === 1 ? toolUse("write", { path: "x.ts", content: "export const x = 1;\n" }) : fauxAssistantMessage("Wrote x.ts");
        }
        if (role === "teamwork_test_writer") {
          return turn === 1 ? toolUse("bash", { command: "node -e 'process.exit(0)'" }) : fauxAssistantMessage('{"pass":true,"evidence":"ok"}');
        }
        return turn === 1 ? toolUse("read", { path: "x.ts" }) : fauxAssistantMessage('{"pass":true,"evidence":"ok"}');
      }),
    );
    const result = await teamwork(host, "[skip-interview] Write x.ts", runDir, new AbortController().signal, () => {});
    assert.match(result, /Delivered x\.ts\./);
    assert.equal(existsSync(join(cwd, "x.ts")), true);
    const gateResult = JSON.parse(readFileSync(join(runDir, "GATE_RESULT.md"), "utf8"));
    assert.equal(gateResult.executed, true);
  }
});
