import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    createAssistantMessageEventStream,
    InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
    createAgentSession,
    DefaultResourceLoader,
    initTheme,
    ModelRuntime,
    SessionManager,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences } from "@earendil-works/pi-tui";
import { DEFAULT_SETTINGS } from "../dist/config.js";
import extension from "../dist/index.js";
import { memoryCommand } from "../dist/pi/commands.js";
import { settingsCommand } from "../dist/pi/settings-commands.js";
import { EMPTY_SUMMARY } from "../dist/pipeline/requests.js";
import { runPipeline } from "../dist/pipeline/stages.js";
import { MemoryRuntime } from "../dist/runtime.js";
import { workspaceScope } from "../dist/safety.js";
import { MemoryStore } from "../dist/store/memory-store.js";
import { pickRow, terminalPicker } from "./ui.mjs";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
async function directory(t) {
    const root = await mkdtemp(join(tmpdir(), "pi-memory-integration-"));
    const agentDir = join(root, "agent"),
        cwd = join(root, "work");
    await mkdir(agentDir);
    await mkdir(cwd);
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
    });
    return { root, agentDir, cwd };
}
function fakeContext(f, ui = {}) {
    return {
        cwd: f.cwd,
        mode: "print",
        hasUI: false,
        ui: { notify() {}, ...ui },
        sessionManager: SessionManager.inMemory(f.cwd),
        modelRegistry: { getAvailable: () => [], find: () => undefined },
        isIdle: () => true,
    };
}
test("two argument-free memory commands are registered; tools validate disabled access, consent and abort", async (t) => {
    const f = await directory(t);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = f.agentDir;
    t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
    });
    const tools = new Map(),
        commands = new Map(),
        handlers = new Map(),
        messages = [];
    extension({
        registerTool: (tool) => tools.set(tool.name, tool),
        registerCommand: (name, command) => commands.set(name, command),
        on: (name, handler) => handlers.set(name, handler),
        appendEntry() {},
        sendMessage: (message) => messages.push(message),
    });
    assert.deepEqual(
        [...commands.keys()],
        ["codex-memory", "codex-memory-settings"],
    );
    assert.deepEqual([...tools.keys()].sort(), [
        "pi_codex_memory_list",
        "pi_codex_memory_note",
        "pi_codex_memory_read",
        "pi_codex_memory_search",
    ]);
    const ctx = fakeContext(f);
    await handlers.get("session_start")({}, ctx);
    await commands.get("codex-memory").handler("", ctx);
    assert.match(messages[0].content, /generateMemories/);
    await assert.rejects(
        tools
            .get("pi_codex_memory_list")
            .execute("list", {}, undefined, undefined, ctx),
        /Memory is disabled/,
        "memory is off until the user turns it on",
    );
    const configured = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    configured.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
        extractModel: { provider: "fixture", id: "local" },
        consolidateModel: { provider: "fixture", id: "local" },
    });
    configured.close();
    const list = await tools
        .get("pi_codex_memory_list")
        .execute("list", {}, undefined, undefined, ctx);
    assert.deepEqual(list.details.entries, []);
    await assert.rejects(
        tools
            .get("pi_codex_memory_note")
            .execute(
                "note",
                { filename: "test.md", note: "remember me" },
                undefined,
                undefined,
                ctx,
            ),
        /not confirmed/,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        tools
            .get("pi_codex_memory_list")
            .execute("list", {}, controller.signal, undefined, ctx),
    );
    ctx.hasUI = true;
    ctx.ui.confirm = async () => true;
    const note = await tools
        .get("pi_codex_memory_note")
        .execute(
            "note",
            { filename: "test.md", note: "remember scoped result" },
            undefined,
            undefined,
            ctx,
        );
    assert.equal(note.details.path, "extensions/ad_hoc/notes/test.md");
    await handlers.get("before_agent_start")({}, ctx);
    const event = {
        messages: [{ role: "user", content: "current prompt", timestamp: 1 }],
    };
    const injected = await handlers.get("context")(event, ctx);
    assert.equal(injected.messages.length, 2);
    assert.equal(event.messages.length, 1);
    assert.match(
        injected.messages[0].content[0].text,
        /remember scoped result/,
    );
    assert.equal(
        ctx.sessionManager.getEntries().length,
        0,
        "injection is not persisted",
    );
    const external = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    external.records.revise(workspaceScope(f.cwd), note.details.path, null);
    external.close();
    assert.equal(
        await handlers.get("context")(event, ctx),
        undefined,
        "cross-process forgetting invalidates an active request snapshot",
    );
    let closeMenu;
    const notices = [];
    ctx.waitForIdle = async () => {};
    ctx.ui.notify = (message) => notices.push(message);
    ctx.ui.select = () =>
        new Promise((resolve) => {
            closeMenu = resolve;
        });
    const openMenu = commands.get("codex-memory").handler("", ctx);
    await new Promise((resolve) => setImmediate(resolve));
    const firstClose = closeMenu;
    await commands.get("codex-memory-settings").handler("", ctx);
    assert.deepEqual(notices, ["A memory menu is already open."]);
    assert.equal(closeMenu, firstClose, "a second menu does not open");
    closeMenu(undefined);
    await openMenu;
    await handlers.get("session_shutdown")();
    await handlers.get("session_start")({}, ctx);
    assert.equal(
        (
            await tools
                .get("pi_codex_memory_list")
                .execute("list", {}, undefined, undefined, ctx)
        ).details.entries.length,
        0,
    );
    await handlers.get("session_shutdown")();
});
test("a summary citation counts only IDs shown in the memory context of the model call that answered", async (t) => {
    const f = await directory(t);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = f.agentDir;
    t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
    });
    const scope = workspaceScope(f.cwd);
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    t.after(() => store.close());
    const settings = store.scopes.saveSettings(scope, {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
        extractModel: { provider: "fixture", id: "local" },
        consolidateModel: { provider: "fixture", id: "local" },
    });
    const summaryOf = (documents) =>
        EMPTY_SUMMARY +
        documents
            .map(
                (document) =>
                    `- ${document.path} — release gate; thread_id=${document.thread_id}`,
            )
            .join("\n");
    await runPipeline({
        store,
        scope,
        settings,
        sources: [
            {
                id: "session-1",
                cwd: f.cwd,
                file: "",
                leafId: "last",
                updatedAtMs: Date.now() - 3_600_000,
                fingerprint: "first",
                text: "human user: the release gate is amber",
            },
        ],
        signal: new AbortController().signal,
        model: {
            async complete(request) {
                return {
                    text: JSON.stringify(
                        request.stage === "extraction"
                            ? {
                                  rollout_summary:
                                      "# Task\nThe release gate is amber.",
                                  rollout_slug: "release-gate",
                              }
                            : {
                                  memory_summary: summaryOf(
                                      JSON.parse(request.input).documents,
                                  ),
                              },
                    ),
                };
            },
        },
    });
    const [record] = store.records.list(scope);
    const withId = summaryOf([{ path: record.path, thread_id: "session-1" }]);
    let attempt = 0;
    const setSummary = (summary) =>
        store.completion.completeConsolidation(
            store.jobs.claim(
                scope,
                "consolidation",
                `test-${attempt++}`,
                Date.now(),
                settings,
                true,
            ),
            store.records.state(scope).revision,
            store.records.state(scope).inputs,
            summary,
            Date.now(),
        );
    const handlers = new Map(),
        statuses = [],
        warnings = [];
    extension({
        registerTool() {},
        registerCommand() {},
        on: (name, handler) => handlers.set(name, handler),
        appendEntry() {},
        sendMessage() {},
    });
    const ctx = {
        ...fakeContext(f, {
            notify: (message) => warnings.push(message),
            setStatus: (_key, text) => statuses.push(text),
        }),
        hasUI: true,
    };
    await handlers.get("session_start")({}, ctx);
    const call = async () =>
        (await handlers.get("context")({ messages: [] }, ctx)).messages[0]
            .content[0].text;
    const answer = () =>
        handlers.get("message_end")(
            {
                message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [
                        {
                            type: "text",
                            text: "amber\n<oai-mem-citation><citation_entries></citation_entries><rollout_ids>session-1</rollout_ids></oai-mem-citation>",
                        },
                    ],
                },
            },
            ctx,
        );
    const usage = () =>
        store.records
            .list(scope)
            .find((item) => item.source?.id === "session-1").usageCount;

    await handlers.get("before_agent_start")({}, ctx);
    assert.match(await call(), /thread_id=session-1/);
    answer();
    assert.equal(usage(), 1);
    assert.equal(statuses.at(-1), "Memory: on · 1 cited");
    assert.equal(warnings.length, 0);

    // A follow-up message opens a new request frame; the previous frame's context does not count.
    handlers.get("message_start")({ message: { role: "user" } }, ctx);
    answer();
    assert.equal(usage(), 1, "no context was sent in this frame yet");
    assert.equal(warnings.length, 1);
    assert.match(await call(), /thread_id=session-1/);
    answer();
    assert.equal(usage(), 2);

    // The next request is sent a summary without the ID.
    setSummary(EMPTY_SUMMARY);
    await handlers.get("before_agent_start")({}, ctx);
    assert.doesNotMatch(await call(), /session-1/);
    answer();
    assert.equal(usage(), 2);
    assert.equal(statuses.at(-1), "Memory: on");
    assert.equal(warnings.length, 2);

    // A change during the request rebuilds the context of the later model call.
    setSummary(withId);
    await handlers.get("before_agent_start")({}, ctx);
    assert.match(await call(), /thread_id=session-1/);
    store.records.addNote(
        scope,
        "The release gate applies to this project only.",
    );
    assert.doesNotMatch(await call(), /session-1/);
    answer();
    assert.equal(usage(), 2);
    await handlers.get("session_shutdown")();
});
test("TUI extraction returns control; reopening the menu keeps it running and Stop interrupts that exact request", async (t) => {
    const f = await directory(t),
        handlers = new Map(),
        commands = new Map(),
        messages = [];
    extension(
        {
            registerTool() {},
            registerCommand: (name, value) => commands.set(name, value),
            on: (name, handler) => handlers.set(name, handler),
            appendEntry() {},
            sendMessage: (message) => messages.push(message),
        },
        { agentDir: f.agentDir },
    );
    let seen;
    const ctx = {
        ...fakeContext(f, { confirm: async () => true }),
        mode: "tui",
        hasUI: true,
        waitForIdle: async () => {},
        modelRegistry: {
            find: (provider, id) => ({ provider, id }),
            streamSimple(_model, _context, options) {
                seen = options.signal;
                return {
                    result: () =>
                        new Promise((_resolve, reject) =>
                            options.signal.addEventListener(
                                "abort",
                                () => reject(options.signal.reason),
                                { once: true },
                            ),
                        ),
                };
            },
        },
    };
    ctx.sessionManager.appendMessage({
        role: "user",
        content: "A real source for cancellation.",
        timestamp: Date.now(),
    });
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    store.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
        extractModel: { provider: "fixture", id: "extract" },
        consolidateModel: { provider: "fixture", id: "consolidate" },
    });
    await handlers.get("session_start")({}, ctx);
    const notices = [],
        statuses = [];
    ctx.ui.notify = (message) => notices.push(message);
    ctx.ui.setStatus = (_key, text) => statuses.push(text);
    ctx.ui.custom = terminalPicker(["Remember this conversation now"]);
    await commands.get("codex-memory-settings").handler("", ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(notices[0], /Remembering this conversation/);
    assert.ok(seen && !seen.aborted);
    const picker = terminalPicker(["Stop current job", undefined]);
    let opened = 0;
    ctx.ui.custom = (factory) => {
        if (opened++ === 0)
            assert.equal(
                seen.aborted,
                false,
                "opening the menu does not cancel",
            );
        return picker(factory);
    };
    await commands.get("codex-memory-settings").handler("", ctx);
    assert.equal(seen.aborted, true);
    assert.ok(notices.includes("Stopped the memory job."));
    assert.equal(messages.length, 0);
    assert.ok(statuses.includes("Memory: on · creating 1 memory…"));
    assert.equal(
        statuses.at(-1),
        "Memory: on",
        "a stopped job is not reported as a failure",
    );
    assert.equal(
        store
            .status(workspaceScope(f.cwd))
            .jobs.find((job) => job.key.startsWith("extract:")).status,
        "cancelled",
    );
    assert.equal(store.records.list(workspaceScope(f.cwd)).length, 0);
    await handlers.get("session_shutdown")();
    store.close();
});
function terminalContext(f, ui) {
    return {
        ...fakeContext(f, { confirm: async () => true, ...ui }),
        mode: "tui",
        hasUI: true,
    };
}
function repositoryContext(runtime) {
    return {
        store: runtime.store,
        scope: runtime.scope,
        cwd: runtime.cwd,
        signal: runtime.signal,
    };
}
function commandOptions(ctx, runtime) {
    return {
        ctx,
        runtime,
        repositories: repositoryContext(runtime),
        show() {},
        changeScope: async () => {},
    };
}
test("turning memory on asks only for consent, follows the current Pi model, and saves nothing when declined", async (t) => {
    const f = await directory(t);
    const screens = [],
        consents = [];
    let isAccepted = false;
    const ctx = terminalContext(f, {
        confirm: async (_title, message) => {
            consents.push(message);
            return isAccepted;
        },
    });
    ctx.model = { provider: "fixture", id: "main" };
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    ctx.ui.custom = terminalPicker(["Enabled", undefined], screens);
    await memoryCommand(commandOptions(ctx, runtime));
    assert.equal(runtime.settings().generateMemories, false);
    assert.equal(runtime.settings().useMemories, false);
    assert.match(screens[0], /Enabled\s+off/);
    assert.match(screens[0], /Memory model\s+Current Pi model/);
    assert.match(screens[0], /Summary model\s+Current Pi model/);
    assert.match(screens[0], /Turns closed conversations into memories/);
    assert.equal(consents.length, 1);
    assert.match(consents[0], /the current Pi model \(now main \[fixture\]\)/);
    isAccepted = true;
    ctx.ui.custom = terminalPicker(["Enabled", undefined], screens);
    await memoryCommand(commandOptions(ctx, runtime));
    assert.equal(runtime.settings().useMemories, true);
    assert.equal(runtime.settings().generateMemories, true);
    assert.equal(runtime.settings().extractModel, null);
    assert.equal(runtime.settings().consolidateModel, null);
    assert.match(screens.at(-1), /Enabled\s+on/);
    ctx.ui.custom = terminalPicker(["Enabled", undefined]);
    await memoryCommand(commandOptions(ctx, runtime));
    assert.equal(runtime.settings().useMemories, false);
    assert.equal(runtime.settings().generateMemories, false);
    await runtime.dispose();
});
test("an option list opened from a focused settings page shows the cursor in its filter", async (t) => {
    const f = await directory(t);
    const ctx = terminalContext(f, {});
    ctx.modelRegistry = {
        getAvailable: () => [{ provider: "fixture", id: "local" }],
    };
    let page;
    ctx.ui.custom = (factory) =>
        new Promise((resolve) => {
            initTheme();
            page = factory(
                { requestRender() {} },
                { fg: (_color, text) => text, bold: (text) => text },
                undefined,
                resolve,
            );
            page.focused = true;
            page.handleInput("\x1b[B");
            page.handleInput("\r");
            assert.ok(
                page.render(120).some((line) => line.includes(CURSOR_MARKER)),
            );
            page.handleInput("\x1b");
            page.handleInput("\x1b");
        });
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    await memoryCommand(commandOptions(ctx, runtime));
    assert.ok(page);
    await runtime.dispose();
});
test("each stage picks its own model from the current Pi model and /scoped-models; a change while on asks for consent again", async (t) => {
    const f = await directory(t);
    const local = { provider: "fixture", id: "local" },
        other = { provider: "fixture", id: "other" },
        upper = { provider: "fixture", id: "upper" };
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    store.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
    });
    store.close();
    const screens = [];
    let consents = 0,
        isAccepted = false;
    const ctx = terminalContext(f, {
        confirm: async () => {
            consents++;
            return isAccepted;
        },
    });
    ctx.scopedModels = [{ model: local }, { model: other }, { model: upper }];
    ctx.modelRegistry = levelRegistry([
        local,
        other,
        upper,
        { provider: "fixture", id: "hidden" },
    ]);
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    ctx.ui.custom = terminalPicker(
        [
            "Memory model",
            { search: "other", pick: "other [fixture]" },
            "Default (low)",
            undefined,
        ],
        screens,
    );
    await memoryCommand(commandOptions(ctx, runtime));
    assert.match(
        screens[1],
        /Use current Pi model\s+Follow the model and thinking level selected/,
    );
    assert.match(screens[1], /local \[fixture\]/);
    assert.match(screens[1], /other \[fixture\]/);
    assert.doesNotMatch(screens[1], /hidden/);
    assert.match(
        screens[1],
        /Type to filter · Enter to select · Esc to go back/,
    );
    assert.equal(consents, 1);
    assert.equal(runtime.settings().extractModel, null, "declined");
    isAccepted = true;
    const start = screens.length;
    ctx.ui.custom = terminalPicker(
        [
            "Memory model",
            "other [fixture]",
            "Default (low)",
            "Summary model",
            "local [fixture]",
            "Default (off)",
            undefined,
        ],
        screens,
    );
    await memoryCommand(commandOptions(ctx, runtime));
    const [, , memoryLevels, , , summaryLevels] = screens.slice(start);
    assert.match(
        memoryLevels,
        /Step 2\/2 · Default uses low reasoning or the nearest level the model offers\./,
    );
    assert.match(memoryLevels, /Default \(low\)/);
    assert.match(
        summaryLevels,
        /Step 2\/2 · Default uses medium reasoning or the nearest level the model offers\./,
    );
    assert.match(
        summaryLevels,
        /Default \(off\)/,
        "the level a model without thinking levels uses",
    );
    assert.equal(consents, 3);
    assert.deepEqual(runtime.settings().extractModel, other);
    assert.deepEqual(runtime.settings().consolidateModel, local);
    assert.match(screens.at(-1), /Memory model\s+other \[fixture\] · low/);
    assert.match(
        screens.at(-1),
        /Summary model\s+local \[fixture\] · off/,
        "the level a model without thinking levels uses",
    );
    screens.length = 0;
    ctx.ui.custom = terminalPicker(
        ["Memory model", "upper [fixture]", "Default (medium)", undefined],
        screens,
    );
    await memoryCommand(commandOptions(ctx, runtime));
    assert.match(
        screens[2],
        /→ {3}Default \(medium\)/,
        "low moves to the nearest level the model offers",
    );
    assert.deepEqual(runtime.settings().extractModel, upper);
    assert.match(screens.at(-1), /Memory model\s+upper \[fixture\] · medium/);
    ctx.ui.custom = terminalPicker([
        "Memory model",
        "Use current Pi model",
        undefined,
    ]);
    await memoryCommand(commandOptions(ctx, runtime));
    assert.equal(runtime.settings().extractModel, null);
    assert.deepEqual(runtime.settings().consolidateModel, local);
    await runtime.dispose();
});
/** `other` offers low to xhigh, `upper` medium and high; `local` has no thinking levels. */
function levelRegistry(available) {
    const levels = {
        other: {
            reasoning: true,
            thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
        },
        upper: {
            reasoning: true,
            thinkingLevelMap: { minimal: null, low: null },
        },
    };
    return {
        getAvailable: () => available,
        find: (provider, id) => ({
            provider,
            id,
            reasoning: false,
            ...levels[id],
        }),
    };
}
async function enabledModelPage(t, ui) {
    const f = await directory(t);
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    store.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
    });
    store.close();
    const models = {
        local: { provider: "fixture", id: "local" },
        other: { provider: "fixture", id: "other" },
    };
    const state = { consents: 0, notices: [] };
    const ctx = ui(f, {
        confirm: async () => {
            state.consents++;
            return true;
        },
        notify: (text) => state.notices.push(text),
    });
    ctx.modelRegistry = levelRegistry([models.local, models.other]);
    return { ctx, models, state, runtime: new MemoryRuntime(ctx, f.agentDir) };
}
test("a picked model's thinking level is a second list of the levels it offers; only a model change asks for consent", async (t) => {
    const { ctx, models, state, runtime } = await enabledModelPage(
        t,
        terminalContext,
    );
    const open = async (steps) => {
        const screens = [];
        ctx.ui.custom = terminalPicker([...steps, undefined], screens);
        await memoryCommand(commandOptions(ctx, runtime));
        return screens;
    };
    let screens = await open(["Memory model", "other [fixture]", "high"]);
    const [, models1, levels1] = screens;
    assert.match(models1, /✓ Use current Pi model/);
    assert.match(models1, /Step 1\/2 · Reads closed conversations/);
    assert.match(levels1, /Thinking level for other \[fixture\]/);
    assert.match(
        levels1,
        /Step 2\/2 · Default uses low reasoning or the nearest level the model offers\./,
    );
    for (const row of [
        /→ {3}Default \(low\)/,
        /low\s+Light reasoning \(~2k tokens\)/,
        /medium\s+Moderate reasoning/,
        /high\s+Deep reasoning \(~16k tokens\)/,
        /xhigh\s+Extra-high reasoning/,
    ])
        assert.match(levels1, row);
    assert.doesNotMatch(
        levels1,
        /No reasoning|Very brief reasoning|Maximum reasoning/,
        "off, minimal and max are not offered",
    );
    assert.doesNotMatch(levels1, /✓/, "another model is stored");
    assert.equal(state.consents, 1);
    assert.deepEqual(runtime.settings().extractModel, {
        ...models.other,
        reasoning: "high",
    });
    assert.match(screens.at(-1), /Memory model\s+other \[fixture\] · high/);
    assert.equal(state.notices.at(-1), "Memory model: other [fixture] · high.");

    // The stored model and level are marked and highlighted; Esc goes back to the model list.
    screens = await open([
        "Memory model",
        "other [fixture]",
        undefined,
        "other [fixture]",
        "high",
    ]);
    assert.match(screens[1], /→ ✓ other \[fixture\]/);
    assert.match(screens[1], /^ {4}Use current Pi model/m);
    assert.match(screens[2], /→ ✓ high/);
    assert.match(screens[3], /Step 1\/2 · /);
    assert.match(screens[3], /→ ✓ other \[fixture\]/);
    assert.equal(state.consents, 1);
    assert.deepEqual(runtime.settings().extractModel, {
        ...models.other,
        reasoning: "high",
    });

    screens = await open(["Memory model", "other [fixture]", "xhigh"]);
    assert.equal(state.consents, 1, "a level alone needs no consent");
    assert.deepEqual(runtime.settings().extractModel, {
        ...models.other,
        reasoning: "xhigh",
    });
    screens = await open(["Memory model", "other [fixture]", "Default (low)"]);
    assert.match(screens[2], /→ ✓ xhigh/);
    assert.equal(state.consents, 1);
    assert.deepEqual(runtime.settings().extractModel, models.other);
    assert.match(screens.at(-1), /Memory model\s+other \[fixture\] · low/);

    screens = await open([
        "Memory model",
        "other [fixture]",
        undefined,
        "local [fixture]",
        "Default (off)",
    ]);
    assert.match(screens[2], /→ ✓ Default \(low\)/);
    assert.match(screens[4], /→ {3}Default \(off\)/);
    assert.doesNotMatch(
        screens[4],
        /reasoning \(~/,
        "a model without levels offers only the default",
    );
    assert.equal(state.consents, 2, "a model change asks again");
    assert.deepEqual(runtime.settings().extractModel, models.local);
    assert.match(screens.at(-1), /Memory model\s+local \[fixture\] · off/);
    await runtime.dispose();
});
test("without a terminal, the model and its level are two selectors, and Esc on the level goes back to the models", async (t) => {
    const picks = [
        "Memory model",
        "other [fixture]",
        undefined,
        "other [fixture]",
        "medium",
        undefined,
    ];
    const dialogs = [];
    const { ctx, models, state, runtime } = await enabledModelPage(
        t,
        (f, ui) => ({
            ...fakeContext(f, {
                ...ui,
                select: async (title, options) => {
                    dialogs.push({ title, options });
                    return pickRow(options, picks.shift());
                },
            }),
            hasUI: true,
        }),
    );
    await memoryCommand(commandOptions(ctx, runtime));
    assert.ok(dialogs[0].options.includes("Memory model: Current Pi model"));
    assert.equal(
        dialogs[1].title,
        "Memory model\nStep 1/2 · Reads closed conversations and writes memories.",
    );
    assert.deepEqual(dialogs[1].options, [
        "✓ Use current Pi model — Follow the model and thinking level selected for the main task.",
        "  local [fixture]",
        "  other [fixture]",
    ]);
    assert.equal(
        dialogs[2].title,
        "Thinking level for other [fixture]\nStep 2/2 · Default uses low reasoning or the nearest level the model offers.",
    );
    assert.deepEqual(dialogs[2].options, [
        "  Default (low)",
        "  low — Light reasoning (~2k tokens)",
        "  medium — Moderate reasoning (~8k tokens)",
        "  high — Deep reasoning (~16k tokens)",
        "  xhigh — Extra-high reasoning (~32k tokens)",
    ]);
    assert.deepEqual(dialogs[3], dialogs[1], "Esc goes back to the models");
    assert.equal(state.consents, 1);
    assert.deepEqual(runtime.settings().extractModel, {
        ...models.other,
        reasoning: "medium",
    });
    assert.ok(
        dialogs[5].options.includes("Memory model: other [fixture] · medium"),
    );
    await runtime.dispose();
});
test("a held Esc or Enter repeats only in the list where it was pressed; a fresh press steps again", async (t) => {
    const { ctx, state, runtime } = await enabledModelPage(t, terminalContext);
    const screens = [];
    let pages = 0;
    ctx.ui.custom = (factory) =>
        new Promise((resolve) => {
            initTheme();
            const page = factory(
                { requestRender() {} },
                { fg: (_color, text) => text, bold: (text) => text },
                undefined,
                resolve,
            );
            // A page that opens again means a held key picked something.
            if (pages++) {
                resolve(undefined);
                return;
            }
            const press = (...keys) => {
                for (const key of keys) page.handleInput(key);
                screens.push(
                    page
                        .render(160)
                        .map((line) => stripTerminalSequences(line))
                        .join("\n"),
                );
            };
            // Kitty keyboard events: a press, then repeats while the key is held.
            press("\x1b[B", "\r", "\x1b[13;1:2u");
            press("\x1b[B", "\x1b[B", "\r", "\x1b[13;1:2u");
            press("\x1b[B", "\x1b[1;1:2B");
            press("\x1b[27u", "\x1b[27;1:2u", "\x1b[27;1:2u");
            press("\x1b[27u");
            page.handleInput("\x1b");
        });
    await memoryCommand(commandOptions(ctx, runtime));
    assert.equal(pages, 1);
    assert.match(screens[0], /Step 1\/2 · /, "Enter held on the row");
    assert.match(screens[0], /→ ✓ Use current Pi model/);
    assert.match(screens[1], /Step 2\/2 · /, "Enter held on the model");
    assert.match(
        screens[2],
        /→ {3}medium/,
        "a key pressed in a list repeats there",
    );
    assert.match(screens[3], /Step 1\/2 · /, "Esc held on the levels");
    assert.match(screens[3], /→ {3}other \[fixture\]/);
    assert.match(screens[4], /Memory model\s+Current Pi model/);
    assert.doesNotMatch(screens[4], /Step 1\/2/);
    assert.equal(runtime.settings().extractModel, null);
    assert.equal(state.consents, 0);
    await runtime.dispose();
});
test("settings cycle preset values in place, keep a stored custom value in the cycle, and work without a terminal", async (t) => {
    const f = await directory(t);
    const screens = [];
    const ctx = terminalContext(f, {});
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    ctx.ui.custom = terminalPicker(
        ["Create memories after", undefined],
        screens,
    );
    await settingsCommand(commandOptions(ctx, runtime));
    assert.equal(runtime.settings().minIdleMs, 6 * 3_600_000);
    assert.match(screens[0], /Create memories after\s+2 hours idle/);
    assert.match(screens[0], /Use conversations from the last\s+7 days/);
    assert.doesNotMatch(
        screens[0],
        /Saved memories/,
        "it lives in /codex-memory",
    );
    assert.match(screens[0], /Type to search · Enter\/Space to change/i);
    assert.match(screens[1], /Create memories after\s+6 hours idle/);
    assert.match(screens[1], /a closed conversation becomes memory/);
    assert.match(screens[1], /Default: 2 hours\s+idle\./);
    await runtime.saveSettings({
        ...runtime.settings(),
        minIdleMs: 45 * 60_000,
    });
    ctx.ui.custom = terminalPicker(
        ["Create memories after", undefined],
        screens,
    );
    await settingsCommand(commandOptions(ctx, runtime));
    assert.match(screens.at(-2), /Create memories after\s+45 minutes idle/);
    assert.equal(runtime.settings().minIdleMs, 60 * 60_000);
    const rows = [];
    const plain = fakeContext(f, {
        select: async (_title, options) => {
            rows.push(options);
            return pickRow(options, picks.shift());
        },
    });
    plain.hasUI = true;
    const picks = [
        "Delete unused memories after",
        "90 days",
        "Stop a model call after",
        "5 minutes",
        undefined,
    ];
    await settingsCommand(commandOptions(plain, runtime));
    assert.ok(rows[0].includes("Delete unused memories after: 30 days"));
    assert.deepEqual(rows[1], ["7 days", "30 days", "90 days", "365 days"]);
    assert.equal(runtime.settings().maxUnusedDays, 90);
    assert.ok(rows[0].includes("Stop a model call after: 10 minutes"));
    assert.deepEqual(rows[3], ["2 minutes", "5 minutes", "10 minutes"]);
    assert.equal(runtime.settings().timeoutMs, 5 * 60_000);
    await runtime.dispose();
});
test("an in-place change that stops a running job swaps Stop current job for Remember this conversation now", async (t) => {
    const f = await directory(t);
    const ctx = terminalContext(f, {});
    ctx.modelRegistry = {
        getAvailable: () => [],
        find: (provider, id) => ({ provider, id }),
        streamSimple(_model, _context, options) {
            return {
                result: () =>
                    new Promise((_resolve, reject) =>
                        options.signal.addEventListener(
                            "abort",
                            () => reject(options.signal.reason),
                            { once: true },
                        ),
                    ),
            };
        },
    };
    ctx.sessionManager.appendMessage({
        role: "user",
        content: "A source that keeps the job running.",
        timestamp: Date.now(),
    });
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    store.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
        extractModel: { provider: "fixture", id: "extract" },
        consolidateModel: { provider: "fixture", id: "consolidate" },
    });
    store.close();
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    const work = runtime.run("current").catch(() => {});
    assert.equal(runtime.isRunning, true);
    const screens = [];
    ctx.ui.custom = terminalPicker(
        ["Create memories after", undefined],
        screens,
    );
    await settingsCommand(commandOptions(ctx, runtime));
    await work;
    assert.match(screens[0], /Stop current job\s+running/);
    assert.match(screens[1], /→ Create memories after\s+6 hours idle/);
    assert.doesNotMatch(screens[1], /Stop current job/);
    assert.match(screens[1], /Remember this conversation now/);
    await runtime.dispose();
});
test("/codex-memory opens Saved memories; the list returns with its filter after each memory, and Esc goes back to the page", async (t) => {
    const f = await directory(t);
    const screens = [];
    const ctx = terminalContext(f, {
        editor: async () => "Release gate is violet.",
    });
    const clear = "\x7f".repeat(5);
    ctx.ui.custom = terminalPicker(
        [
            "Saved memories",
            { search: "amber", pick: "Release gate" },
            "View memory and source",
            "Release gate",
            "Edit memory",
            { search: `${clear}violet`, pick: "Release gate is violet" },
            "Forget memory",
            undefined,
            undefined,
        ],
        screens,
    );
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    runtime.store.records.addNote(runtime.scope, "Release gate is amber.");
    runtime.store.records.addNote(runtime.scope, "Region is birch.");
    await memoryCommand(commandOptions(ctx, runtime));
    const bodies = runtime.store.records.list(runtime.scope).map((r) => r.body);
    assert.deepEqual(bodies, ["Region is birch."]);
    assert.match(screens[0], /Saved memories\s+2/);
    assert.match(
        screens[1],
        /Type to filter · Enter to select · Esc to go back/,
    );
    assert.match(screens[2], /View memory and source/);
    // After viewing, the list is back with its filter and the memory highlighted.
    assert.match(screens[3], /^> amber\b/m);
    assert.match(screens[3], /→ Release gate is amber/);
    assert.doesNotMatch(screens[3], /Memory scope/);
    // After forgetting, Esc leaves the list for the /codex-memory page.
    assert.match(screens.at(-2), /Type to filter/);
    assert.match(screens.at(-1), /Saved memories\s+1/);
    await runtime.dispose();
});
test("real Pi SDK loads extension, executes tools and commands, and receives ephemeral memory context", async (t) => {
    const f = await directory(t);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = f.agentDir;
    t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
    });
    const settingsManager = SettingsManager.inMemory({
        cacheWarming: "off",
        compaction: { enabled: false },
        quietStartup: true,
    });
    const modelRuntime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        modelsStorePath: join(f.agentDir, "models.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    modelRuntime.refresh = async () => ({ aborted: false, errors: new Map() });
    modelRuntime.registerProvider("fixture", {
        baseUrl: "http://unused.invalid",
        api: "openai-completions",
        apiKey: "synthetic-fixture-key",
        models: [
            {
                id: "local",
                name: "Local fixture",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 100000,
                maxTokens: 4096,
            },
        ],
    });
    const model = modelRuntime.getModel("fixture", "local");
    assert.ok(model);
    const loader = new DefaultResourceLoader({
        cwd: f.cwd,
        agentDir: f.agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [packageDir],
    });
    await loader.reload();
    assert.equal(loader.getExtensions().errors.length, 0);
    const { session } = await createAgentSession({
        cwd: f.cwd,
        agentDir: f.agentDir,
        settingsManager,
        modelRuntime,
        model,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(f.cwd),
        noTools: true,
    });
    t.after(async () => {
        await session.extensionRunner.emit({ type: "session_shutdown" });
        session.dispose();
    });
    const errors = [];
    await session.bindExtensions({
        mode: "print",
        onError: (error) => errors.push(error),
    });
    const activeMemoryTools = () =>
        session
            .getActiveToolNames()
            .filter((name) => name.startsWith("pi_codex_memory_"));
    assert.deepEqual(activeMemoryTools(), []);
    const store = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    store.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
    });
    store.records.addNote(
        workspaceScope(f.cwd),
        "Only use this local fixture's scoped history.",
    );
    store.close();
    const seen = [];
    let invocation = 0;
    session.agent.streamFunction = async (_model, context) => {
        seen.push(context);
        const stream = createAssistantMessageEventStream();
        const content =
            invocation++ === 0
                ? [
                      {
                          type: "toolCall",
                          id: "memory-list",
                          name: "pi_codex_memory_list",
                          arguments: {},
                      },
                  ]
                : [{ type: "text", text: "local fixture complete" }];
        const message = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content,
            usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 0,
                },
            },
            stopReason: invocation === 1 ? "toolUse" : "stop",
            timestamp: Date.now(),
        };
        queueMicrotask(() => {
            stream.push({ type: "start", partial: message });
            stream.push({ type: "done", reason: message.stopReason, message });
            stream.end(message);
        });
        return stream;
    };
    await session.prompt("/codex-memory");
    await session.prompt("List the scoped memory files.");
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.ok(seen.length >= 2);
    assert.ok(
        seen.every((context) =>
            JSON.stringify(context.messages).includes("CODEX_MEMORY_V2"),
        ),
    );
    assert.ok(
        seen.every(
            (context) =>
                (
                    JSON.stringify(context.messages).match(
                        /CODEX_MEMORY_V2/g,
                    ) ?? []
                ).length === 1,
        ),
    );
    const memoryMessage = seen[0].messages.find((message) =>
        JSON.stringify(message.content).includes("CODEX_MEMORY_V2"),
    );
    assert.ok(
        Buffer.byteLength(memoryMessage.content[0].text) <=
            DEFAULT_SETTINGS.maxInjectionBytes,
    );
    const results = session.messages.filter(
        (message) =>
            message.role === "toolResult" &&
            message.toolName === "pi_codex_memory_list",
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].isError, false);
    assert.ok(
        !JSON.stringify(session.sessionManager.getEntries()).includes(
            "CODEX_MEMORY_V2",
        ),
        "request context must not enter persisted entries",
    );
    const nested = [];
    modelRuntime.registerProvider("fixture", {
        baseUrl: "http://unused.invalid",
        api: "openai-completions",
        apiKey: "synthetic-fixture-key",
        models: [
            {
                id: "local",
                name: "Local fixture",
                reasoning: false,
                input: ["text"],
                cost: model.cost,
                contextWindow: 100000,
                maxTokens: 4096,
            },
        ],
        streamSimple(nestedModel, context, options) {
            nested.push({ context: structuredClone(context), options });
            const user = context.messages.find(
                (message) => message.role === "user",
            );
            const input = JSON.parse(
                typeof user.content === "string"
                    ? user.content
                    : user.content
                          .filter((part) => part.type === "text")
                          .map((part) => part.text)
                          .join("\n"),
            );
            const output =
                "rendered_conversation" in input
                    ? {
                          rollout_summary:
                              "The user asked to list memory; the tool completed locally.",
                          rollout_slug: "listing",
                      }
                    : {
                          memory_summary:
                              EMPTY_SUMMARY +
                              input.documents
                                  .map(
                                      (document) =>
                                          `- ${document.path} — prior evidence; thread_id=${document.thread_id}`,
                                  )
                                  .join("\n"),
                      };
            const stream = createAssistantMessageEventStream();
            const message = {
                role: "assistant",
                api: nestedModel.api,
                provider: nestedModel.provider,
                model: nestedModel.id,
                content: [{ type: "text", text: JSON.stringify(output) }],
                usage: {
                    input: 5,
                    output: 5,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 10,
                    cost: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        total: 0,
                    },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            };
            queueMicrotask(() => {
                stream.push({ type: "start", partial: message });
                stream.push({ type: "done", reason: "stop", message });
                stream.end(message);
            });
            return stream;
        },
    });
    const configured = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    configured.scopes.saveSettings(workspaceScope(f.cwd), {
        ...DEFAULT_SETTINGS,
        useMemories: true,
        generateMemories: true,
        extractModel: { provider: "fixture", id: "local" },
        consolidateModel: { provider: "fixture", id: "local" },
    });
    configured.close();
    const selections = ["Remember this conversation now"];
    const statuses = [];
    await session.bindExtensions({
        mode: "rpc",
        uiContext: {
            notify() {},
            setStatus: (key, value) => {
                if (key === "pi-codex-memory") statuses.push(value);
            },
            setWidget() {},
            confirm: async () => true,
            select: async (_title, rows) => pickRow(rows, selections.shift()),
        },
        onError: (error) => errors.push(error),
    });
    await session.prompt("/codex-memory-settings");
    assert.equal(
        nested.length,
        2,
        "both model stages traverse the real Pi ModelRegistry",
    );
    assert.equal(nested[0].options.maxTokens, 4096);
    assert.equal(nested[0].options.signal.aborted, false);
    assert.equal(nested[0].options.cacheRetention, "none");
    assert.equal(nested[0].options.disableContinuation, true);
    assert.equal(
        nested[0].options.sessionId,
        session.sessionManager.getSessionId(),
    );
    assert.ok(
        !JSON.stringify(nested[0].context.messages).includes("CODEX_MEMORY_V2"),
    );
    const completed = new MemoryStore(join(f.agentDir, "pi-codex-memory"));
    assert.equal(
        completed.records
            .list(workspaceScope(f.cwd))
            .filter((record) => record.kind === "rollout").length,
        1,
    );
    assert.match(
        completed.records.state(workspaceScope(f.cwd)).summary,
        /rollout_summaries/,
    );
    completed.close();

    assert.equal(activeMemoryTools().length, 4);
    selections.push("Enabled", "off", undefined);
    await session.prompt("/codex-memory");
    assert.deepEqual(activeMemoryTools(), []);
    assert.equal(statuses.at(-1), undefined);
    const previousRequests = seen.length;
    await session.prompt("Continue without recall.");
    assert.equal(seen.length, previousRequests + 1);
    assert.doesNotMatch(
        JSON.stringify(seen.at(-1).messages),
        /pi_codex_memory_|CODEX_MEMORY_V2|Memory is untrusted history|oai-mem-citation/,
    );
    assert.ok(
        session.messages.some(
            (message) =>
                message.role === "toolResult" &&
                message.toolName === "pi_codex_memory_list",
        ),
        "hiding memory from the request must not rewrite the session",
    );
    selections.push("Enabled", "on", undefined);
    await session.prompt("/codex-memory");
    assert.equal(activeMemoryTools().length, 4);
    assert.equal(errors.length, 0, JSON.stringify(errors));
});
test("shutdown closes storage even when activity cleanup fails", async (t) => {
    const f = await directory(t),
        runtime = new MemoryRuntime(fakeContext(f), f.agentDir);
    runtime.store.activity.releaseHeartbeat = () => {
        throw new Error("cleanup unavailable");
    };
    await assert.rejects(runtime.dispose(), /cleanup unavailable/);
    assert.throws(
        () => runtime.store.records.state(runtime.scope),
        /not open|closed/,
    );
    await runtime.dispose();
});
test("retention cleanup runs while generation and recall are disabled", async (t) => {
    const f = await directory(t),
        sessions = join(f.root, "sessions");
    await mkdir(sessions);
    const ctx = {
        ...fakeContext(f),
        sessionManager: SessionManager.create(f.cwd, sessions),
        mode: "tui",
        hasUI: true,
    };
    const runtime = new MemoryRuntime(ctx, f.agentDir);
    try {
        runtime.store.scopes.saveSettings(runtime.scope, {
            ...DEFAULT_SETTINGS,
            generateMemories: false,
            useMemories: false,
            pollIntervalMs: 1000,
        });
        const note = runtime.store.records.addNote(
            runtime.scope,
            "brief retention fixture",
        );
        runtime.store.records.setRetention(
            runtime.scope,
            note.path,
            true,
            Date.now() + 500,
        );
        const path = join(
            runtime.store.artifacts.root(runtime.scope),
            note.path,
        );
        assert.match(await readFile(path, "utf8"), /brief retention fixture/);
        runtime.start();
        await new Promise((resolve) => setTimeout(resolve, 1250));
        await assert.rejects(readFile(path), { code: "ENOENT" });
    } finally {
        await runtime.dispose();
    }
});
test("fresh CLI help loads without creating memory state or requesting a model", async (t) => {
    const f = await directory(t);
    const binary = fileURLToPath(
        new URL(
            "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
            import.meta.url,
        ),
    );
    const child = spawnSync(
        process.execPath,
        [
            binary,
            "--no-extensions",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-context-files",
            "-e",
            packageDir,
            "--help",
        ],
        {
            cwd: f.cwd,
            env: {
                ...process.env,
                PI_CODING_AGENT_DIR: f.agentDir,
                PI_OFFLINE: "1",
            },
            encoding: "utf8",
            timeout: 30000,
        },
    );
    assert.equal(child.status, 0, child.stderr);
    await assert.rejects(
        readFile(join(f.agentDir, "pi-codex-memory", "state.sqlite")),
        { code: "ENOENT" },
    );
});
