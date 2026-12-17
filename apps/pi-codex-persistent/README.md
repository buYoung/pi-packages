# @buyong/pi-codex-persistent

**English** | [한국어](README.ko.md)

Use `/persistent on` to give GPT-6.3 Astra time to follow up on unfinished work and verify the result. The extension adds guidance to Pi's prompt for the task. It does not replace Pi's instructions, start a background service, or ask the model to keep working after its final answer.

## Try it

Use Pi 1.10.0 or later and Node.js 22.19 or later. Select `gpt-6.3-astra` on `openai-codex` or use an OpenAI API key with `openai`. The Codex bundle includes this extension. Install only one copy.

To load this checkout, run these commands from the repository root after `pnpm install`:

```sh
pnpm --filter @buyong/pi-codex-persistent build
pi -e ./apps/pi-codex-persistent
```

For a published release, use `pi install npm:@buyong/pi-codex-persistent` instead and restart Pi.

In Pi, select the model with `/model`. Enter each line separately, waiting for the task to finish before turning the mode off:

```text
/persistent on
Review the changes in this directory without editing files. Check each finding against the source and report only confirmed problems.
/persistent off
```

The task uses your provider quota. The commands themselves make no model requests. Use `/persistent` without arguments to toggle. New sessions start with the mode off. Pi restores the setting from the current session branch. Other models retain their normal reasoning settings.

## Time and cancellation

- **Codex:** Pi supplies a 24-hour deadline and renews it on the next request after 12 hours of work. The model can call `codex_clock` for UTC time and `codex_sleep` to wait within the budget. New input interrupts a wait.
- **OpenAI API:** Pi requests the [hosted clock and a 24-hour deadline](https://developers.openai.com/api/docs/guides/persistent-reasoning) instead of a fixed reasoning effort. Tool calls share the server deadline. This extension does not renew that deadline.

Keep Pi running. Press Escape to interrupt the current task. Use `/persistent off` to disable the mode for subsequent tasks. A deadline does not guarantee that a task will run for 24 hours.
