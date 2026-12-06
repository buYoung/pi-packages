// The MCP server that serves pi's tools to Claude Code, and the name Claude Code gives
// each served tool. Live tool calls, rebuilt transcripts, and the skills block must agree.
export const MCP_SERVER_NAME = "custom-tools";
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
