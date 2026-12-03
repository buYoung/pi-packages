import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ActiveCallTracker } from "../dist/active-call.js";
import { ApprovalStore, createElicitationHandler } from "../dist/elicitation.js";
import { BridgeLog } from "../dist/log.js";

function makeToolApprovalParams({
    toolName = "get_app_state",
    app = "Antigravity",
    sensitive = false,
} = {}) {
    return {
        message: `Allow Computer Use to use "${app}"?`,
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
        _meta: {
            codex_approval_kind: "mcp_tool_call",
            connector_id: "computer-use",
            connector_name: "Computer Use",
            persist: ["session", "always"],
            riskLevel: "low",
            tool_name: toolName,
            codex_sensitive_action: sensitive,
        },
    };
}

function makeHost({ approvals, selectImpl }) {
    const activeCalls = new ActiveCallTracker();
    const ctx = {
        hasUI: true,
        ui: {
            select: selectImpl,
        },
    };
    return createElicitationHandler({
        activeCalls,
        getFallbackContext: () => ctx,
        log: new BridgeLog(),
        approvals,
    });
}

test("remembers Allow for this session in memory without writing to disk", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-approvals-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "approvals.json");

    let prompts = 0;
    const handler = makeHost({
        approvals: new ApprovalStore(filePath),
        selectImpl: async (_title, labels) => {
            prompts++;
            return labels.find((l) => l.startsWith("Allow for this session"));
        },
    });

    const first = await handler(
        makeToolApprovalParams({ toolName: "get_app_state", app: "Antigravity" }),
        {},
    );
    assert.deepEqual(first, { action: "accept", _meta: { persist: "session" } });
    assert.equal(prompts, 1);

    const second = await handler(
        makeToolApprovalParams({ toolName: "click", app: "Antigravity" }),
        {},
    );
    assert.deepEqual(second, { action: "accept", _meta: { persist: "session" } });
    assert.equal(prompts, 1);

    // Different app still prompts.
    const otherApp = await handler(
        makeToolApprovalParams({ toolName: "click", app: "Finder" }),
        {},
    );
    assert.deepEqual(otherApp, { action: "accept", _meta: { persist: "session" } });
    assert.equal(prompts, 2);

    // Fresh store (new session) does not remember session-only approvals.
    let freshPrompts = 0;
    const freshHandler = makeHost({
        approvals: new ApprovalStore(filePath),
        selectImpl: async (_title, labels) => {
            freshPrompts++;
            return labels.find((l) => l.startsWith("Allow —"));
        },
    });
    await freshHandler(
        makeToolApprovalParams({ toolName: "click", app: "Antigravity" }),
        {},
    );
    assert.equal(freshPrompts, 1);
});

test("persists Always allow to disk across store instances", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-approvals-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "approvals.json");

    let prompts = 0;
    const handler = makeHost({
        approvals: new ApprovalStore(filePath),
        selectImpl: async (_title, labels) => {
            prompts++;
            return labels.find((l) => l.startsWith("Always allow"));
        },
    });

    const first = await handler(
        makeToolApprovalParams({ toolName: "get_app_state", app: "Antigravity" }),
        {},
    );
    assert.deepEqual(first, { action: "accept", _meta: { persist: "always" } });
    assert.equal(prompts, 1);

    // New store instance loads persisted approval from disk without prompting.
    let reloadedPrompts = 0;
    const reloadedHandler = makeHost({
        approvals: new ApprovalStore(filePath),
        selectImpl: async () => {
            reloadedPrompts++;
            throw new Error("should not prompt");
        },
    });
    const second = await reloadedHandler(
        makeToolApprovalParams({ toolName: "click", app: "Antigravity" }),
        {},
    );
    assert.deepEqual(second, { action: "accept", _meta: { persist: "always" } });
    assert.equal(reloadedPrompts, 0);
});

test("never caches or auto-approves sensitive actions", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-approvals-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "approvals.json");
    const approvals = new ApprovalStore(filePath);

    let prompts = 0;
    const handler = makeHost({
        approvals,
        selectImpl: async (_title, labels) => {
            prompts++;
            return labels.find((l) => l.startsWith("Always allow"));
        },
    });

    await handler(
        makeToolApprovalParams({ toolName: "get_app_state", app: "Antigravity" }),
        {},
    );
    assert.equal(prompts, 1);

    await handler(
        makeToolApprovalParams({
            toolName: "click",
            app: "Antigravity",
            sensitive: true,
        }),
        {},
    );
    assert.equal(prompts, 2);
});

test("fails closed when approvals.json is corrupt", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-approvals-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "approvals.json");
    await writeFile(filePath, "{not-valid-json", "utf8");

    let prompts = 0;
    const handler = makeHost({
        approvals: new ApprovalStore(filePath),
        selectImpl: async (_title, labels) => {
            prompts++;
            return labels.find((l) => l.startsWith("Allow —"));
        },
    });

    const result = await handler(
        makeToolApprovalParams({ toolName: "click", app: "Antigravity" }),
        {},
    );
    assert.deepEqual(result, { action: "accept" });
    assert.equal(prompts, 1);
});
