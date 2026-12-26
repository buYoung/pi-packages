# Changelog

## [Unreleased]

## [0.3.12] - 2026-12-26

### Improved

- Computer Use now uses `@earendil-works/pi-mcp` 1.12.0.

## [0.3.11] - 2026-12-23

### Improved

- Update `@earendil-works/pi-mcp` to 1.11.0.

## [0.3.10] - 2026-12-12

### Improved

- Update `@earendil-works/pi-mcp` to 1.10.0. Closing a stdio server no longer hangs when its launcher exits and leaves a process holding its output open.

## [0.3.9] - 2026-12-10

### Improved

- Update `@earendil-works/pi-mcp` to 1.9.0.

## [0.3.8] - 2026-12-06

### Fixed

- Other bug fixes

## [0.3.7] - 2026-12-04

### Improved

- Update `@earendil-works/pi-mcp` to 1.8.0.

## [0.3.6] - 2026-11-28

### Improved

- Update `@earendil-works/pi-mcp` to 1.7.0.
- Approval dialogs report a permission wait to terminals that show program status (OSC 7501), on Pi 1.6.1 and later.

### Fixed

- Browser Use no longer fails with `The browser access host is unavailable` on Codex Desktop 26.1120 and later, which launch the runtime with a `--require-browser-access` flag.

## [0.3.5] - 2026-11-21

### Improved

- Update `@earendil-works/pi-mcp` to 1.6.0.

## [0.3.4] - 2026-11-17

### Improved

- Update `@earendil-works/pi-mcp` to 1.5.2.

## [0.3.3] - 2026-11-07

### Improved

- Update `@earendil-works/pi-mcp` to 1.5.0.

## [0.3.2] - 2026-11-06

### Fixed

- Computer Use connects to the native service again on current Codex Desktop builds. The service accepts a connection only from a process chain that contains a Desktop-signed process, so the bridge now starts the runtime below Desktop's own signed node. Without this, app calls failed with `Sky Computer Use native pipe startup failed`.
- The bridge runs the runtime executable inside Codex Desktop's browser-access shell wrapper instead of starting the shell itself.

## [0.3.1] - 2026-11-02

### New

- Pi 1.5.0 and later show what changed in this package after you update it.

### Improved

- The package now contains only the files Pi loads and is about half its previous size. Type declarations and source maps are no longer included, and the documentation is no longer included; it remains on GitHub.

## [0.3.0] - 2026-10-29

### New

- With Computer Use on, `/computer-use-check` now connects to the native service through a temporary runtime and lists apps once, so the report shows whether Computer Use actually answers. No app is operated, and the session's server is not touched.

### Fixed

- Browser Use tasks no longer fail with `The browser access host is unavailable`. Runtime approval dialogs still apply.

## [0.2.1] - 2026-10-21

### Improved

- The README keeps the setup path and a summary of approval, cancellation, and output limits, and the usage guide owns the detailed rules, including the start conditions and expected result of the browser task.

## [0.2.0] - 2026-10-21

### Improved

- Logs summarize image sizes without serializing the image payloads.
- After the first connection, sessions start the `cua_repl` server on the first tool call instead of at session start, using a saved tool catalog. Sessions and subagents that never use Computer Use no longer keep an idle server, and session startup no longer waits for it.

### Fixed

- Oversized MCP responses now fail the running call with an error instead of waiting indefinitely for cancellation; the connection stays usable.
- Large runtime errors now follow the same output limit and full-output file handling as other results.
- Unexpected server exits update the footer, and runtime startup/shutdown failures are visible in print/JSON mode.
- Shutdown no longer leaves its turn-notification wait timer active after cleanup.

## [0.1.3] - 2026-10-20

### Improved

- Source code, issues, and release notes moved to the [pi-packages](https://github.com/buYoung/pi-packages) repository.
- The npm archive includes the usage guide at `docs/usage.md` and `docs/usage.ko.md` instead of under `docs/computer-use/`.
