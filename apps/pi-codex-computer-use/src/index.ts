import { dirname, join } from "node:path";
import {
    type ExtensionAPI,
    type ExtensionContext,
    getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { registerCodexComputerUseCommand } from "./commands.js";
import { BridgeLog } from "./connection/log.js";
import { SharedServer } from "./connection/shared-server.js";
import { ToolCatalogStore } from "./connection/tool-catalog.js";
import { createElicitationHandler } from "./elicitation/dialog.js";
import { PersistentApprovalStore } from "./elicitation/persistent-approvals.js";
import {
    DEFAULT_FEATURE_STATE,
    FeatureSettingsStore,
    type SettingsLoadResult,
} from "./settings/settings.js";
import { ActiveCallTracker } from "./tools/active-call.js";
import {
    registerBridgeTools,
    type ToolBridgeDependencies,
} from "./tools/tools.js";
import {
    lastAssistantStop,
    notifyTurnEnded,
    TurnTracker,
} from "./tools/turn.js";

export const SETTINGS_DIRECTORY_NAME = "codex-computer-use";
export const LOG_FILE_NAME = "mcp.log";
export const CATALOG_FILE_NAME = "tool-catalog.json";
export const APPROVALS_FILE_NAME = "approvals.json";

/** `<agentDir>/codex-computer-use/settings.json`, where agentDir honors `PI_CODING_AGENT_DIR`. */
export function defaultSettingsPath(): string {
    return join(getAgentDir(), SETTINGS_DIRECTORY_NAME, "settings.json");
}

/**
 * Extension entry. Loads the feature flags on `session_start` and registers the bridged tools. The
 * one `cua_repl` server starts on the first tool call when a cached tool catalog matches the runtime
 * plan and features, and at `session_start` otherwise. Forwards turn ends and restarts on settings
 * changes. Nothing starts in this factory itself.
 */
export default function codexComputerUseExtension(pi: ExtensionAPI): void {
    const settingsPath = defaultSettingsPath();
    const store = new FeatureSettingsStore(settingsPath);
    const log = new BridgeLog(join(dirname(settingsPath), LOG_FILE_NAME));
    const catalogStore = new ToolCatalogStore(
        join(dirname(settingsPath), CATALOG_FILE_NAME),
    );
    const persistentApprovals = new PersistentApprovalStore(
        join(dirname(settingsPath), APPROVALS_FILE_NAME),
    );
    const turn = new TurnTracker();
    let settings: SettingsLoadResult = {
        source: "defaults",
        state: { ...DEFAULT_FEATURE_STATE },
    };
    let registeredToolNames: string[] = [];
    let notify:
        | ((message: string, type: "info" | "warning" | "error") => void)
        | undefined;
    let sessionContext: ExtensionContext | undefined;
    const activeCalls = new ActiveCallTracker();
    const elicitationHandler = createElicitationHandler({
        activeCalls,
        getFallbackContext: () => sessionContext,
        log,
        persistentApprovals,
    });
    const bridgeDeps: ToolBridgeDependencies = {
        getConnection: () => server.connection,
        connect: (options) => server.connect(options),
        ensureTurn: () => turn.ensure(),
        log,
        describeServer: () => server.describe(),
        // A cancelled js call means the user interrupted the run (Codex: Interrupt).
        onCancelled: () => turn.recordOutcome("aborted"),
        activeCalls,
    };
    const server = new SharedServer({
        log,
        catalogStore,
        elicitationHandler,
        getFeatureState: () => settings.state,
        notify: (message, type) => notify?.(message, type),
        onCatalogChange: (catalog) => {
            registeredToolNames = registerBridgeTools(
                pi,
                catalog,
                bridgeDeps,
                registeredToolNames,
            );
        },
    });

    pi.on("session_start", async (event, ctx) => {
        notify = (message, type) => {
            ctx.ui.notify(message, type);
            // No-UI modes implement notify as a no-op; keep failures visible there too.
            if (!ctx.hasUI) process.stderr.write(`${message}\n`);
        };
        sessionContext = ctx;
        settings = await store.load();
        if (settings.source === "invalid") {
            const message = `Codex Computer Use: ${settings.error}. Both features are off for this session.`;
            notify(message, "error");
        }
        await server.prepare(ctx, `session_start:${event.reason}`);
    });
    pi.on("agent_start", () => {
        const started = turn.begin();
        log.write("agent-start", { turnId: started.turnId });
    });
    pi.on("agent_end", (event) => {
        const { stopReason, errorMessage, isAborted } = lastAssistantStop(
            event.messages,
        );
        log.write("agent-end", {
            turnId: turn.currentTurn?.turnId,
            stopReason,
            errorMessage,
        });
        if (isAborted) turn.recordOutcome("aborted");
    });
    pi.on("agent_before_settle", (event) => {
        log.write("agent-before-settle", {
            outcome: event.outcome,
            turnId: turn.currentTurn?.turnId,
        });
        turn.recordOutcome(event.outcome);
    });
    pi.on("agent_settled", (_event, ctx) => {
        const settled = turn.settle();
        log.write("agent-settled", {
            turnId: settled?.turnId,
            outcome: settled?.outcome,
            hookEventName: settled?.hookEventName,
            serverRunning: server.isRunning(),
        });
        const connection = server.connection;
        if (!settled || !connection) return;
        // Not awaited: node_repl answers only after a still-running (cancelled) js call finishes.
        server.trackPendingNotification(
            notifyTurnEnded(
                connection,
                ctx.sessionManager.getSessionId(),
                settled,
                log,
            ),
        );
    });
    pi.on("session_shutdown", async (event) => {
        await server.stop(`session_shutdown:${event.reason}`);
    });

    registerCodexComputerUseCommand(pi, {
        settingsPath,
        getSettings: () => settings,
        updateState: async (next, ctx) => {
            await store.save(next);
            settings = { source: "file", state: next };
            await server.prepare(ctx, "settings-change");
        },
        describeServer: () => server.describe(),
        log,
    });
}

export { CHECK_COMMAND_NAME, COMMAND_NAME, COMMAND_USAGE } from "./commands.js";
export {
    type BridgeConnection,
    type ComposedEnvironment,
    composeEnvironment,
    DEFAULT_CLIENT_INFO,
    type ElicitationHandler,
    type ElicitationParams,
    type ElicitationResult,
    enabledSurfaces,
    type OpenConnectionOptions,
    openConnection,
    PROTOCOL_VERSION,
} from "./connection/connection.js";
export { BridgeLog, redactSecrets } from "./connection/log.js";
export {
    catalogKey,
    isSameCatalog,
    type ServerCatalog,
    type ToolCatalog,
    ToolCatalogStore,
} from "./connection/tool-catalog.js";
export {
    AUTO_APPROVE_RESPONSE,
    type Classification,
    classify,
    DECLINE_REASONS,
    type DisplayParam,
    declineWithMessage,
    type ElicitationKind,
    type FormField,
    isMessageOnlySchema,
    type PersistMode,
    parseFormFields,
} from "./elicitation/classification.js";
export {
    type ApprovalChoice,
    buildOptions,
    createElicitationHandler,
    type DialogOption,
    type ElicitationHost,
    formatDialogTitle,
    responseForChoice,
} from "./elicitation/dialog.js";
export {
    isMacOSRuntimeApprovalsBlocked,
    MACOS_APPROVALS_RELATIVE_PATH,
    MACOS_GROUP_CONTAINER_RELATIVE_PATH,
    PersistentApprovalStore,
    type PersistentApprovalStoreOptions,
    persistentApprovalApp,
    type RuntimeApprovalAccessOptions,
} from "./elicitation/persistent-approvals.js";
export {
    BROWSER_FAMILY,
    type BrowserCheckOptions,
    browserPrerequisiteChecks,
    type ChromeDiagnostics,
    locateChromeDiagnostics,
} from "./prerequisites/browser-checks.js";
export {
    checkPrerequisites,
    type PrerequisiteOptions,
} from "./prerequisites/checks.js";
export {
    type ConnectionCheckOptions,
    checkServiceConnection,
} from "./prerequisites/connection-check.js";
export {
    type CheckStatus,
    formatPrerequisiteReport,
    formatSetupGuide,
    type PrerequisiteCheck,
    type PrerequisiteReport,
    type SetupScriptResult,
} from "./prerequisites/report.js";
export {
    applyBrowserEnvironment,
    BROWSER_BACKENDS_VARIABLE,
    CODEX_DESKTOP_BUNDLE_ID,
    CUA_REPL_SERVER_NAME,
    type DiscoveryOptions,
    describeRuntime,
    discoverRuntime,
    locateServiceApp,
    pluginCacheDir,
    type RuntimeDiscovery,
    type RuntimeManifest,
    type RuntimePlan,
    type RuntimeUnavailable,
    type RuntimeUnavailableReason,
    readRuntimeManifest,
    SERVICE_APP_NAME,
    SERVICE_APP_PATH_VARIABLE,
    type ServiceAppLocation,
    SURFACES_VARIABLE,
    TRUSTED_SERVICES_VARIABLE,
} from "./runtime/discovery.js";
export {
    APP_PATH_OVERRIDE_VARIABLE,
    CODEX_HOME_VARIABLE,
    describePlatform,
    detectPlatform,
    PLATFORM_OVERRIDE_VARIABLE,
    type PlatformInfo,
    type PlatformVerification,
    resolveCodexHome,
    type SupportedPlatform,
} from "./runtime/platform.js";
export {
    DEFAULT_FEATURE_STATE,
    DISABLED_FEATURE_STATE,
    describeFeatureState,
    type FeatureKey,
    FeatureSettingsStore,
    type FeatureState,
    SettingsError,
    type SettingsLoadResult,
    type SettingsSource,
    validateFeatureState,
} from "./settings/settings.js";
export { type ActiveCall, ActiveCallTracker } from "./tools/active-call.js";
export {
    type BridgeToolDetails,
    type BridgeToolResult,
    BYTES_PER_TOKEN,
    bridgeToolName,
    buildCallMeta,
    type CallMetaInput,
    convertCallToolResult,
    EXPOSED_TOOLS,
    NAMESPACE_NAME,
    registerBridgeTools,
    SERVER_NAME,
    TOOL_NAMES,
    type ToolBridgeDependencies,
    truncateMiddle,
} from "./tools/tools.js";
export {
    type HookEventName,
    hookEventNameFor,
    notifyTurnEnded,
    type SettledTurn,
    type TurnInfo,
    TurnTracker,
} from "./tools/turn.js";
