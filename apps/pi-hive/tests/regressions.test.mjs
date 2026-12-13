import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createEditTool, createReadTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "../src/boost-evidence.ts";
import { boost } from "../src/boost.ts";
import register from "../src/index.ts";
import { learn } from "../src/learn.ts";
import { Worker } from "../src/runtime/model.ts";
import { hostTools } from "../src/runtime/tools.ts";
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

test("A progress post cannot suppress the worker's final text result", async (t) => {
  const cwd = isolatedProject(t);
  const { host, model } = fixture(cwd);
  model.setResponses([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator working" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("RESULT: 43"),
  ]);
  const session = new Swarm({ sendMessage() {}, appendUsage() {} }, newSwarm(host, "local"));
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
