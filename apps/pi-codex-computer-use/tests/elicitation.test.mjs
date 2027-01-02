import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BridgeLog } from "../dist/connection/log.js";
import { classify } from "../dist/elicitation/classification.js";
import { createElicitationHandler } from "../dist/elicitation/dialog.js";
import {
    isMacOSRuntimeApprovalsBlocked,
    PersistentApprovalStore,
    persistentApprovalApp,
} from "../dist/elicitation/persistent-approvals.js";
import { ActiveCallTracker } from "../dist/tools/active-call.js";

function appApprovalParams(overrides = {}) {
    return {
        message: 'Allow Computer Use to use "Loon"?',
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
        _meta: {
            codex_approval_kind: "mcp_tool_call",
            connector_id: "computer-use",
            connector_name: "Computer Use",
            persist: ["session", "always"],
            riskLevel: "low",
            tool_name: "get_app_state",
            tool_params: { app: "com.loon.Loon" },
            tool_params_display: [
                { name: "app", display_name: "App", value: "Loon" },
            ],
            ...(overrides._meta ?? {}),
        },
        ...overrides.top,
    };
}

function errnoError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

function mockHost({ dir, isRuntimeBlocked, select }) {
    const approvalsPath = join(dir, "approvals.json");
    const logPath = join(dir, "mcp.log");
    const log = new BridgeLog(logPath);
    const activeCalls = new ActiveCallTracker();
    const persistentApprovals = new PersistentApprovalStore(approvalsPath, {
        isRuntimeBlocked,
    });
    const ctx = {
        hasUI: true,
        ui: {
            select,
            input: async () => undefined,
        },
    };
    const handler = createElicitationHandler({
        activeCalls,
        getFallbackContext: () => ctx,
        log,
        persistentApprovals,
    });
    return { approvalsPath, handler, persistentApprovals };
}

test("classify extracts tool_params.app and persistentApprovalApp gates eligibility", () => {
    const eligible = classify(appApprovalParams());
    assert.equal(eligible.appId, "com.loon.Loon");
    assert.equal(persistentApprovalApp(eligible), "com.loon.loon");

    // Org policy omits "always": must not qualify for persistent fallback.
    const sessionOnly = classify(
        appApprovalParams({ _meta: { persist: ["session"] } }),
    );
    assert.equal(persistentApprovalApp(sessionOnly), undefined);

    // Sensitive actions and user-input forms must never be auto-approved.
    const sensitive = classify(
        appApprovalParams({ _meta: { codex_sensitive_action: true } }),
    );
    assert.equal(persistentApprovalApp(sensitive), undefined);

    const userInput = classify(
        appApprovalParams({ _meta: { codex_requires_user_input: true } }),
    );
    assert.equal(persistentApprovalApp(userInput), undefined);

    // Non-computer-use connectors or missing app param do not qualify.
    const otherConnector = classify(
        appApprovalParams({ _meta: { connector_id: "browser-use" } }),
    );
    assert.equal(persistentApprovalApp(otherConnector), undefined);

    const audio = classify(
        appApprovalParams({
            _meta: {
                tool_name: "start_audio_recording",
                tool_params: {},
                persist: ["session"],
            },
        }),
    );
    assert.equal(audio.appId, undefined);
    assert.equal(persistentApprovalApp(audio), undefined);
});

test("isMacOSRuntimeApprovalsBlocked detects EPERM/EACCES only on darwin", async () => {
    assert.equal(
        await isMacOSRuntimeApprovalsBlocked({
            platform: "win32",
            homeDir: "/Users/test",
            checkAccess: async () => {
                throw errnoError("EPERM");
            },
        }),
        false,
    );

    assert.equal(
        await isMacOSRuntimeApprovalsBlocked({
            platform: "darwin",
            homeDir: "/Users/test",
            checkAccess: async () => {
                throw errnoError("EPERM");
            },
        }),
        true,
    );

    assert.equal(
        await isMacOSRuntimeApprovalsBlocked({
            platform: "darwin",
            homeDir: "/Users/test",
            checkAccess: async (path) => {
                if (path.endsWith("ComputerUseAppApprovals.json"))
                    throw errnoError("EACCES");
            },
        }),
        true,
    );

    assert.equal(
        await isMacOSRuntimeApprovalsBlocked({
            platform: "darwin",
            homeDir: "/Users/test",
            checkAccess: async () => {
                throw errnoError("ENOENT");
            },
        }),
        false,
    );

    assert.equal(
        await isMacOSRuntimeApprovalsBlocked({
            platform: "darwin",
            homeDir: "/Users/test",
            checkAccess: async () => {},
        }),
        false,
    );
});

test("PersistentApprovalStore persists normalized bundle IDs atomically and fails closed on corrupt files", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-approvals-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "approvals.json");
    const store = new PersistentApprovalStore(path, {
        isRuntimeBlocked: async () => true,
    });

    assert.equal(await store.has("com.loon.Loon"), false);
    await store.allow("  com.loon.Loon ");
    await store.allow("COM.LOON.LOON");
    await store.allow("com.TickTick.task.mac");

    assert.equal(await store.has("com.loon.Loon"), true);
    assert.equal(await store.has("com.ticktick.task.mac"), true);

    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(saved, {
        version: 1,
        apps: ["com.loon.loon", "com.ticktick.task.mac"],
    });
    if (process.platform !== "win32")
        assert.equal((await stat(path)).mode & 0o777, 0o600);

    // Corrupt files fail closed and are not overwritten.
    await writeFile(path, "{not-json");
    assert.equal(await store.has("com.loon.Loon"), false);
    await assert.rejects(() => store.allow("com.example.App"));
});

test("Always allow falls back to PersistentApprovalStore when macOS TCC blocks the runtime store", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-dialog-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let promptCount = 0;
    const { approvalsPath, handler } = mockHost({
        dir,
        isRuntimeBlocked: async () => true,
        select: async (_title, labels) => {
            promptCount += 1;
            return labels.find((label) => label.startsWith("Always allow"));
        },
    });

    // First call prompts and still forwards persist: "always" on the wire.
    const first = await handler(appApprovalParams(), {});
    assert.deepEqual(first, { action: "accept", _meta: { persist: "always" } });
    assert.equal(promptCount, 1);
    assert.equal(existsSync(approvalsPath), true);

    // Second call (different tool_name and casing) auto-accepts without prompting,
    // seeding node_repl's writable session store when "session" is offered.
    const second = await handler(
        appApprovalParams({
            _meta: {
                tool_name: "click",
                tool_params: { app: "COM.LOON.LOON" },
            },
        }),
        {},
    );
    assert.deepEqual(second, {
        action: "accept",
        _meta: { persist: "session" },
    });
    assert.equal(promptCount, 1);

    // When only "always" is offered (no "session"), auto-accepts with plain accept.
    const alwaysOnly = await handler(
        appApprovalParams({ _meta: { persist: ["always"] } }),
        {},
    );
    assert.deepEqual(alwaysOnly, { action: "accept" });
    assert.equal(promptCount, 1);

    // A fresh handler instance (new Pi session) still remembers the approval.
    let newSessionPrompts = 0;
    const nextSession = mockHost({
        dir,
        isRuntimeBlocked: async () => true,
        select: async () => {
            newSessionPrompts += 1;
            return undefined;
        },
    });
    const third = await nextSession.handler(appApprovalParams(), {});
    assert.deepEqual(third, {
        action: "accept",
        _meta: { persist: "session" },
    });
    assert.equal(newSessionPrompts, 0);

    // If org policy later removes "always", the fallback must not bypass it.
    const orgRestricted = await handler(
        appApprovalParams({ _meta: { persist: ["session"] } }),
        {},
    );
    assert.equal(promptCount, 2);
    assert.deepEqual(orgRestricted, { action: "cancel" });
});

test("Does not store or auto-approve when the runtime store is accessible or user picks session/once", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cua-accessible-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // Accessible runtime store (e.g. Full Disk Access or Windows): Pi stays hands-off.
    let accessiblePrompts = 0;
    const accessible = mockHost({
        dir,
        isRuntimeBlocked: async () => false,
        select: async (_title, labels) => {
            accessiblePrompts += 1;
            return labels.find((label) => label.startsWith("Always allow"));
        },
    });
    assert.deepEqual(await accessible.handler(appApprovalParams(), {}), {
        action: "accept",
        _meta: { persist: "always" },
    });
    assert.equal(existsSync(accessible.approvalsPath), false);
    assert.deepEqual(await accessible.handler(appApprovalParams(), {}), {
        action: "accept",
        _meta: { persist: "always" },
    });
    assert.equal(accessiblePrompts, 2);

    // Blocked store, but user chooses "Allow for this session": must not save as Always allow.
    const sessionDir = await mkdtemp(join(tmpdir(), "pi-cua-session-only-"));
    t.after(() => rm(sessionDir, { recursive: true, force: true }));
    const sessionChoice = mockHost({
        dir: sessionDir,
        isRuntimeBlocked: async () => true,
        select: async (_title, labels) =>
            labels.find((label) => label.startsWith("Allow for this session")),
    });
    assert.deepEqual(await sessionChoice.handler(appApprovalParams(), {}), {
        action: "accept",
        _meta: { persist: "session" },
    });
    assert.equal(existsSync(sessionChoice.approvalsPath), false);
});
