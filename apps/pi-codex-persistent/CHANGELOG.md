# Changelog

## [Unreleased]

## [0.1.1] - 2026-12-27

### New

- Added `/persistent` for long-running tasks with GPT-6.3 Astra. Pi saves the setting for each session branch.
- Persistent mode works with `openai-codex/gpt-6.3-astra` (Codex login) and `openai/gpt-6.3-astra` (OpenAI API key). With any other model, `/persistent on` shows a warning and the mode stays off.
- On Codex, each task gets a 24-hour deadline. Pi sets a new 24-hour deadline on the next model request once 12 hours have passed.
- On the OpenAI API, the server's 24-hour deadline applies. It includes time spent waiting for tools and does not renew.
- On Codex, GPT-6.3 Astra can read the current UTC time and the task deadline with `codex_clock`, and wait up to 12 hours with `codex_sleep`. Sending a message interrupts the wait.
- On Codex, Pi continues the task automatically when the model signals that its turn is unfinished.
- `/persistent` is included in the `@buyong/pi-codex` bundle, so you don't need to install this package separately.
