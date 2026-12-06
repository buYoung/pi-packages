import type { createToolServer } from "../../adapters/claude/mcp-server.js";
import type { PromptStream } from "../../adapters/claude/types.js";
import type { ProviderConfigurationServices } from "../../configuration/types.js";
import type { LoggingServices } from "../../diagnostics/types.js";
import type { MirrorStoreServices } from "../session/types.js";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import type { Context, Tool } from "@earendil-works/pi-ai";
import type { Effect } from "effect";

export type McpContent = Array<
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
>;

export interface McpResult {
	content: McpContent;
	isError?: boolean;
	toolCallId?: string;
	[key: string]: unknown;
}

/** An MCP handler parked until pi delivers its tool result. */
export interface PendingToolCall {
	toolName: string;
	resolve: (result: McpResult) => void;
}

/** The query-owned state that tool calls park on and results settle. Each SDK query owns
 *  one; the query registry decides which owner a delivered result belongs to. */
export interface ToolCallOwner {
	readonly pendingToolCalls: Map<string, PendingToolCall>;
	readonly pendingResults: Map<string, McpResult>;
	readonly promptStream: PromptStream | null;
	readonly piSessionId: string | null;
	missedSteer: boolean;
	releasePendingToolCalls(reason: string): void;
}

export interface ToolBridgeServices {
	readonly buildMcpServers: (tools: Tool[], queryCtx: ToolCallOwner) => Record<string, ReturnType<typeof createToolServer>> | undefined;
	readonly deliverToolResults: (c: ToolCallOwner, results: McpResult[], steer: ContentBlockParam[] | null, contextLength: number) => Effect.Effect<void>;
	readonly drainForAbort: (c: ToolCallOwner, promptStream: PromptStream) => void;
	readonly extractAllToolResults: (context: Context) => McpResult[];
	readonly mapToolArgs: (toolName: string, args: Record<string, unknown> | undefined) => Record<string, unknown>;
	readonly piToolNameFor: (name: string, customToolNameToPi: Map<string, string>) => string | undefined;
	readonly resolveMcpTools: (context: Context) => {
		mcpTools: Tool[];
		customToolNameToSdk: Map<string, string>;
		customToolNameToPi: Map<string, string>;
	};
}

/** The session-mirror operations a missed steer needs. */
export type ToolBridgeSessions = Pick<MirrorStoreServices, "sessionStateFor" | "setSessionStateFor">;

export interface ToolBridgeDependencies {
	diagnostics: LoggingServices;
	sessions: ToolBridgeSessions;
	configuration: ProviderConfigurationServices;
}
