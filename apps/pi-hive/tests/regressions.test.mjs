import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createEditTool, createEventBus, createReadTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "../src/boost-evidence.ts";
import { boost } from "../src/boost.ts";
import register from "../src/index.ts";
import { learn } from "../src/learn.ts";
import { workerContext } from "../src/runtime/context.ts";
import { answer, Worker } from "../src/runtime/model.ts";
import { hostTools } from "../src/runtime/tools.ts";
import { linkedWorktree } from "../src/runtime/workspace.ts";
import { Board, killWorkers, makeMember, post } from "../src/swarm/board.ts";
import { assignFiles, ownsFile } from "../src/swarm/ownership.ts";
import { newSwarm, resumeAddressed, restore, Swarm } from "../src/swarm/runtime.ts";
import { teamwork } from "../src/teamwork/workflow.ts";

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

test("Worker conversations keep prompt caching; one-shot answers keep no provider state", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  const seen = [];
  const reply = (_, options) => {
    seen.push([options.cacheRetention, options.disableContinuation]);
    return seen.length === 1
      ? fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage("Done");
  };
  model.setResponses([reply, reply, reply]);
  const worker = new Worker({ host, model: host.model, directory: cwd, role: "reader", instructions: "Check" });
  const read = { name: "read", parameters: { type: "object", properties: {} }, run: async () => "actual" };
  await worker.ask("Inspect", [read], new AbortController().signal);
  await answer(host, "Summarize", new AbortController().signal);
  assert.deepEqual(seen, [
    [undefined, undefined],
    [undefined, undefined],
    ["none", true],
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
    const system = context.systemPrompt ?? JSON.stringify(context.messages.filter((m) => m.role === "system"));
    const role = system.match(/Worker role: (\w+)\./)[1];
    const last = context.messages.at(-1);
    if (system.includes("invoke_subagent")) dispatch.push(role);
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
    const prompt = context.systemPrompt ?? JSON.stringify(context.messages.filter((m) => m.role === "system"));
    const role = prompt.match(/Worker role: (\w+)\./)[1];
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

test("Learn refuses a lossy edit before presenting the diff", async (t) => {
  const cwd = project(t);
  const { host, model } = fixture(cwd);
  const file = join(cwd, "AGENTS.md");
  const original = Buffer.from([0xc7, 0xd1, 0x0a, 0x61]);
  writeFileSync(file, original);
  model.setResponses([fauxAssistantMessage('{"kind":"rule","reason":"update","lesson":"replace a"}')]);
  await assert.rejects(learn(host, "update", join(cwd, "proposal"), new AbortController().signal), /non-UTF-8/);
  assert.deepEqual(readFileSync(file), original);
});

test("Learn rejects a skill that Pi cannot load", async (t) => {
  const cwd = project(t);
  const { host, model } = fixture(cwd);
  model.setResponses([
    fauxAssistantMessage('{"kind":"skill","name":"example","reason":"update","lesson":"test"}'),
    fauxAssistantMessage('---\nname: example\ndescription: ""\n---\nBody'),
  ]);
  const ctx = { ...host, hasUI: true, ui: { select: async () => "Apply" } };
  await assert.rejects(learn(ctx, "new skill", join(cwd, "proposal"), new AbortController().signal), /description/);
  assert.ok(!existsSync(join(cwd, ".agents/skills/example/SKILL.md")));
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
    requests.push({ prompt: context.systemPrompt, tools: context.tools.map((tool) => tool.name) });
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
    assert.match(requests[0].prompt, /quoted only for its constraints/);
    assert.match(requests[0].prompt, /셸 명령 금지/);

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
  const roleOf = (context) => context.systemPrompt.match(/Worker role: ([\w-]+)\./)[1];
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
  assert.deepEqual(trimmed.messages, [task]);
  assert.match(trimmed.prompt, /Earlier context was omitted/);

  // High measured usage on an older turn calibrates costs proportionally without falsely rejecting a short assignment.
  const old = userMsg("a".repeat(2000));
  const reply = assistantMsg("ok", 2400);
  const current = userMsg("short follow-up");
  const calibrated = workerContext([old, reply, current], current, "prompt", [], 2000, 400);
  assert.deepEqual(calibrated.messages, [current]);
  assert.match(calibrated.prompt, /Earlier context was omitted/);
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
      post(state, guest, `@coordinator [done 1/2] ${"x".repeat(1300)}`);
      post(state, guest, `@coordinator [done 2/2] ${"y".repeat(1300)}`);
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
