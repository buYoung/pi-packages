# Changelog

## [Unreleased]

## [0.8.3] - 2026-12-27

### Improved

- With `/persistent on`, Pi asks GPT-6.3 Astra to return to unfinished work after answering a follow-up, and to check that every active request is done before it finishes.
- On Codex, Persistent mode tells the model the current time as a task runs.
- On Codex, a single `codex_sleep` wait is now limited to 12 hours.

### Fixed

- On Codex, Persistent mode no longer stops when the model signals that its turn is unfinished without calling a tool.

## [0.8.2] - 2026-12-26

### New

- Fast Mode applies the selected speed to supported Hive worker models without changing the parent session’s status.

### Improved

- Computer Use now uses `@earendil-works/pi-mcp` 1.12.0.

### Fixed

- Turning Memory off hides memory tools, instructions and earlier memory calls and results from the model without deleting saved history.

## [0.8.1] - 2026-12-23

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.11.0.

## [0.8.0] - 2026-12-21

### New

- The bundle now includes `@buyong/pi-codex-persistent`. On Pi 1.10.0 or later, select GPT-6.3 Astra and run `/persistent on`.

## [0.7.8] - 2026-12-12

### New

- Auto Review saves **Allow for this session** for MCP tools with the Pi session, so resuming or reloading that session does not ask again (included `@buyong/pi-codex-auto-review`).

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.10.0.
- Fast mode's built-in list, used when the model catalog cannot be read, covers `openai-codex` `gpt-6.3-astra` (included `@buyong/pi-codex-fast-mode`).

## [0.7.7] - 2026-12-10

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.9.0.

## [0.7.6] - 2026-12-06

### Improved

- Auto Review no longer ships code used only by its tests to validate test evidence (included `@buyong/pi-codex-auto-review`).

### Fixed

- Other bug fixes (included `@buyong/pi-codex-computer-use`, `@buyong/pi-codex-image-gen`, and `@buyong/pi-codex-memory`).

## [0.7.5] - 2026-12-04

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.8.0.

## [0.7.4] - 2026-11-28

### New

- Image generation can create simple animated GIFs when `"gif": true` is set in the image settings file (included `@buyong/pi-codex-image-gen`).
- Auto Review `.rules` files can use `prefix_rule(..., canonical_matching=True)` from Codex `rust-v0.172.0` (included `@buyong/pi-codex-auto-review`).

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.7.0.
- Auto Review and Computer Use approval dialogs report a permission wait to terminals that show program status (OSC 7501), on Pi 1.6.1 and later.
- Auto Review follows the Guardian policy from Codex `rust-v0.172.0`. Saved allow rules from earlier versions are asked again (included `@buyong/pi-codex-auto-review`).
- Fast mode's built-in list, used when the model catalog cannot be read, covers `openai-codex` `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra` (included `@buyong/pi-codex-fast-mode`).
- Fast mode's built-in list, used when the model catalog cannot be read, no longer includes `gpt-5.4`, which Codex removed (included `@buyong/pi-codex-fast-mode`).

### Fixed

- Browser Use no longer fails with `The browser access host is unavailable` on Codex Desktop 26.1120 and later.

## [0.7.2] - 2026-11-21

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.6.0.

## [0.7.1] - 2026-11-17

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.5.2, and memory declares tool schemas as plain JSON Schema without the `typebox` peer dependency.

## [0.7.0] - 2026-11-11

### New

- In `/codex-memory-settings`, **Stop a model call after** sets how long one memory or summary request may run, 10 minutes by default (included `@buyong/pi-codex-memory` 0.3.0).

### Improved

- **BREAKING:** The memory database moves to version 2, and earlier versions of the memory extension refuse to open it. After updating, restart every open Pi session or run `/reload` in it (included `@buyong/pi-codex-memory` 0.3.0).
- A conversation too long for one model call is split at its compactions into parts, and each part becomes its own memory (included `@buyong/pi-codex-memory` 0.3.0).

### Fixed

- Session files larger than 16 MiB, such as long conversations with many screenshots, now become memory, and the summary reflects every memory instead of only those that fit in one model call (included `@buyong/pi-codex-memory` 0.3.0).

## [0.6.5] - 2026-11-10

### New

- **Memory model** and **Summary model** in `/codex-memory` now also set a thinking level, and **Use current Pi model** follows the Pi session's thinking level (included `@buyong/pi-codex-memory` 0.2.0).

### Improved

- Unused memories leave the summary at its next update instead of emptying it, and answers that cite the summary count as memory use (included `@buyong/pi-codex-memory` 0.2.0).

## [0.6.4] - 2026-11-07

### Improved

- Computer Use uses `@earendil-works/pi-mcp` 1.5.0 (included `@buyong/pi-codex-computer-use` 0.3.3).

## [0.6.3] - 2026-11-06

### Fixed

- Computer Use reconnects to Codex Desktop's native service on current Desktop builds (included `@buyong/pi-codex-computer-use` 0.3.2).

## [0.6.2] - 2026-11-02

### Improved

- `/codex-imagen`, the `image_gen` call and result rows, and their error messages are now in English (included `@buyong/pi-codex-image-gen` 0.3.3).

## [0.6.1] - 2026-11-02

### New

- Pi 1.5.0 and later show what changed in this package after you update it.

### Improved

- The package is about 60% smaller. The bundled components and their dependencies now contain only the files Pi loads, without type declarations, source maps, READMEs, or documentation.

## [0.6.0] - 2026-10-29

### New

- With Computer Use on, `/computer-use-check` connects to the native service through a temporary runtime and lists apps once, without operating an app or touching the session's server.

### Improved

- Include Auto Review 0.8.0, Computer Use 0.3.0, and Memory 0.1.1.

### Fixed

- Auto Review no longer starts MCP servers twice or registers a second `/mcp` alongside another MCP extension. The host's MCP support connects the servers; Auto Review reviews calls through Pi's `tool_call` hook.
- Browser Use tasks no longer fail with `The browser access host is unavailable`. Runtime approval dialogs still apply.

### Removed

- Auto Review's embedded MCP configuration: `createGuardExtension()` now accepts only `mcp: false`, which disables MCP review. MCP connections require Pi's built-in support or a replacement such as pi-mcp-adapter.
- Auto Review's answers to MCP approval requests (`elicitation/create`) and transport-level binding of reviewed inputs. Extensions loaded after Auto Review can change MCP input after review.

## [0.5.0] - 2026-10-28

### New

- Includes Codex memory v2 with `/codex-memory` management, scoped recall and opt-in automatic generation (`@buyong/pi-codex-memory` 0.1.0); requires Pi 1.4.0+ and Node.js 22.19+.
- Fast and Ultrafast support follows the OpenAI Codex model catalog, so models such as `gpt-6.1-terra` can be selected without an extension update (included `@buyong/pi-codex-fast-mode` 0.5.0).

### Improved

- The bundle now requires Pi 1.4.0 or later, up from 1.0.0, because the included memory extension uses Pi 1.4.0 APIs. The other components keep their own compatibility requirements.

## [0.4.1] - 2026-10-21

### Improved

- The README shows what `pi list` prints after installation, and the bundled components include their revised documentation.

## [0.4.0] - 2026-10-21

### New

- Automatic review guards Pi's Windows `powershell` tool like `bash` (included `@buyong/pi-codex-auto-review` 0.7.0).
- `/codex-fast session` overrides speed for the current session without changing saved preferences (included `@buyong/pi-codex-fast-mode` 0.4.0).
- `image_gen` calls show a short summary with a clickable saved path, and clicking a generated image zooms it to fit the terminal height (included `@buyong/pi-codex-image-gen` 0.3.0).

### Improved

- Computer Use starts its `cua_repl` server on the first tool call instead of at session start, so sessions and subagents that never use it no longer keep an idle server (included `@buyong/pi-codex-computer-use` 0.2.0).
- Image generation bounds large backend responses, returns an error for empty or invalid image data, and respects cancellation while loading local references.
- Automatic review's masking no longer slows down on repeated unterminated private-key headers in JSON or on whitespace-heavy non-matches with healthcare-number detection (included `@buyong/redact` 0.1.4).

### Fixed

- Automatic review keeps protected paths denied across Windows path forms and case or Unicode-normalization differences, resends a review after a transient failure, and keeps rules and approvals that another running Pi session saved.
- Computer Use fails oversized MCP responses instead of waiting indefinitely, and reports unexpected server exits and startup failures.
- Fast mode no longer loses other models' changes when several Pi sessions save settings at once.

## [0.3.3] - 2026-10-20

### Improved

- Automatic review's guarded CLI and SDK start on Pi 1.0.0 and later (included `@buyong/pi-codex-auto-review` 0.6.0). Pi versions other than 1.0.0 and 1.1.0 no longer fail with `UNSUPPORTED_PI`; versions before 1.0.0 still do.
- Source code, issues, and release notes moved to the [pi-packages](https://github.com/buYoung/pi-packages) repository.
