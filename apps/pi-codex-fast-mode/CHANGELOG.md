# Changelog

## [Unreleased]

## [0.5.4] - 2026-12-26

### New

- Hive workers use the speed selected for their model without changing the parent session’s status or last request record.

## [0.5.3] - 2026-12-12

### Improved

- The built-in list used when the model catalog cannot be read offers Fast for `openai-codex` `gpt-6.3-astra`.

## [0.5.2] - 2026-11-28

### Improved

- The built-in list used when the model catalog cannot be read offers Fast for `openai-codex` `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra`, and no longer lists `openai-codex` `gpt-5.4`, which Codex removed.

## [0.5.1] - 2026-11-02

### New

- Pi 1.5.0 and later show what changed in this package after you update it.

### Improved

- The package now contains only the files Pi loads. Type declarations and source maps are no longer included.

## [0.5.0] - 2026-10-28

### New

- Like the Codex CLI, Fast and Ultrafast support now follows the OpenAI Codex model catalog, so models such as `gpt-6.1-terra` can be selected without an extension update. The catalog is read at session start with Pi's `openai-codex` login, or else the `openai` provider's login, and its speed tiers are saved for use when neither lookup works; unlisted models, and sessions with neither a lookup nor saved tiers, use the built-in list.
- While the catalog loads at session start, the first request and `/codex-fast` commands wait up to five seconds for it, so they use the catalog's tiers instead of the built-in list.
- With `--offline` or `PI_OFFLINE` set, the extension skips the catalog lookup and uses the saved tiers in `<agentDir>/codex-fast-mode/service-tiers.json`.

## [0.4.1] - 2026-10-21

### Improved

- The README quick start explains how to reach the model row in `/codex-fast` and what `/codex-fast status` reports, and the settings section describes the legacy fields written on save and what happens when settings cannot be loaded.

## [0.4.0] - 2026-10-21

### New

- Override speed for the current session with `/codex-fast session` or the first settings row, without changing saved preferences.

### Fixed

- Concurrent settings saves from multiple Pi sessions no longer lose other models' changes.
- Model-list sorting documentation now matches the settings screen.

## [0.3.2] - 2026-10-20

### Improved

- Source code, issues, and release notes moved to the [pi-packages](https://github.com/buYoung/pi-packages) repository.
