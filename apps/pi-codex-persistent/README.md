# @buyong/pi-codex-persistent

**English** | [한국어](README.ko.md)

In Persistent mode, Pi gives GPT-6.3 Astra a deadline instead of a fixed reasoning level. Keep Pi open while the task runs.

## Install

Requires Pi 1.10.0+ and Node.js 22.19+. Skip installation if your `@buyong/pi-codex` bundle already includes `/persistent`.

Run `pi install npm:@buyong/pi-codex-persistent` and restart Pi. If the version you need isn't on npm yet, [run from source](#run-from-source).

## Use Persistent mode

1. In `/model`, select `openai-codex/gpt-6.3-astra` (Codex login) or `openai/gpt-6.3-astra` (OpenAI API key).
2. Run `/persistent on`. When Pi shows `Persistent mode on.`, send your task.

To check the setup on Codex, ask “Use `codex_clock` to show the current UTC time and the task deadline.” The two times should be about 24 hours apart.

Press Esc to stop the current task. Use `/persistent off` to disable the mode for future tasks. `/persistent` alone toggles it.

New sessions start with the mode off. When you resume a branch, Pi restores its last setting.

## Deadlines

Each task starts with a 24-hour deadline and can finish sooner. Longer tasks can use more of your subscription quota or increase API costs.

- **Codex:** After 12 hours, Pi sets a new 24-hour deadline on the next model request. Sending a message interrupts `codex_sleep`.
- **OpenAI API:** The [server deadline](https://developers.openai.com/api/docs/guides/persistent-reasoning) includes time spent waiting for tools and does not renew automatically.

## Run from source

From the repository root:

```sh
pnpm install
pnpm --filter @buyong/pi-codex-persistent build
pi -e ./apps/pi-codex-persistent
```
