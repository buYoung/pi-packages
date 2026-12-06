import type { createBridgeRuntime } from "./runtime.js";
import type { GetChildEnv } from "../adapters/claude/types.js";
import type { InstanceRegistryServices } from "../adapters/pi/types.js";
import type { ProviderConfigurationServices } from "../configuration/types.js";
import type { LoggingServices } from "../diagnostics/types.js";
import type { PlanDetectionServices } from "../features/models/types.js";
import type { ProviderPromptsServices } from "../features/prompt/types.js";
import type { QueryRegistryServices } from "../features/query/types.js";
import type { MirrorStoreServices } from "../features/session/types.js";
import type { AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Effect } from "effect";

export interface RequestServices {
	readonly streamClaudeAgentSdk: (model: Model<any>, context: Context, options?: SimpleStreamOptions) => Effect.Effect<AssistantMessageEventStream, unknown>;
}

export interface BridgeRuntimeOptions {
	/** Called before each Claude Code child of this instance starts. */
	getChildEnv?: GetChildEnv;
}

export type BridgeRuntime = ReturnType<typeof createBridgeRuntime>;

export interface SessionEventsServices {
	readonly armStaleContexts: () => void;
	readonly markRebuildForSession: (sessionId: string | null, event: string) => void;
}

export type BridgeStream = (model: Model<any>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

export interface PiBridgeServices {
	readonly streamSimple: BridgeStream;
	readonly register: (pi: ExtensionAPI) => void;
}

export interface PiBridgeDependencies {
	streamSimple: BridgeStream;
	diagnostics: LoggingServices;
	configuration: ProviderConfigurationServices;
	plans: PlanDetectionServices;
	sessions: MirrorStoreServices;
	prompts: ProviderPromptsServices;
	queries: QueryRegistryServices;
	instances: InstanceRegistryServices;
}
