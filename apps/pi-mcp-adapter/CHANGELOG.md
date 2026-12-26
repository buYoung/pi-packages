# Changelog

## [Unreleased]

## [0.1.14] - 2026-12-26

### Improved

- MCP Adapter uses `@earendil-works/pi-mcp` 1.12.0 and Effect 4.2.2.

## [0.1.13] - 2026-12-23

### Improved

- Update `@earendil-works/pi-mcp` to 1.11.0.

## [0.1.12] - 2026-12-12

### Improved

- Update `@earendil-works/pi-mcp` to 1.10.0. Closing a stdio server no longer hangs when its launcher exits and leaves a process holding its output open.

### Fixed

- With Pi 1.10.0 or later, a codemode script that calls a tool of a server that is still connecting waits for the server instead of failing with `tools.mcp__<server>__<tool> does not exist`. When the server fails to connect or needs a sign-in, the script gets the reason.

## [0.1.11] - 2026-12-10

### Improved

- Update `@earendil-works/pi-mcp` to 1.9.0.

## [0.1.10] - 2026-12-06

### Improved

- Update the Effect runtime dependency to 4.2.0.

## [0.1.9] - 2026-12-04

### Improved

- Update `@earendil-works/pi-mcp` to 1.8.0.

## [0.1.8] - 2026-11-28

### Improved

- Update `@earendil-works/pi-mcp` to 1.7.0 and the Effect runtime dependency to 4.1.6.
- The prompt for a sign-in redirect URL reports an authentication wait to terminals that show program status (OSC 7501), on Pi 1.6.1 and later.
- Use the MCP result schema and model content conversion that `@earendil-works/pi-mcp` 1.6.1 provides, instead of local copies. Tool results and schemas are unchanged.

## [0.1.7] - 2026-11-21

### Improved

- Update `@earendil-works/pi-mcp` to 1.6.0.

## [0.1.6] - 2026-11-17

### Improved

- Update `@earendil-works/pi-mcp` to 1.5.2 and remove the unused `typebox` peer dependency.

## [0.1.5] - 2026-11-07

### Improved

- Update `@earendil-works/pi-mcp` to 1.5.0 and the Effect runtime dependency to 4.1.2.

### Fixed

- Signing in to an MCP server opens only `http:` and `https:` authorization URLs. Before, a server's OAuth metadata could make sign-in launch a `file:` or custom-protocol URL.

## [0.1.4] - 2026-11-02

### Improved

- The Korean changelog is no longer included in the package; it remains on GitHub.

## [0.1.3] - 2026-10-29

### Improved

- Update the Effect runtime dependency to 4.0.7.

## [0.1.2] - 2026-10-29

### Fixed

- Pi no longer exits with an uncaught exception after an OAuth token refresh.

## [0.1.1] - 2026-10-29

### Fixed

- Other bug fixes

## [0.1.0] - 2026-10-28

### New

- MCP servers connect to Pi through this package instead of Pi's built-in MCP support, with the same `mcp.json`, `/mcp` manager, and tool exposures.
- The text limit of MCP results can be set in bytes: a tool's `_meta["pi/maxOutputBytes"]`, else the server's `maxOutputBytes`, else the top-level `maxOutputBytes` of `mcp.json`, else 20 KB.
- Other extensions read the `_meta` of each MCP tool through the `tool-meta` channel of `pi.events`.
