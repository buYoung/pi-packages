# @buyong/pi-codex-fast-mode

**English** | [한국어](README.ko.md)

Choose Standard, Fast or Ultrafast for OpenAI requests without changing your model or endpoint. **Session speed overrides model speed, which overrides global speed.**

The requested tier can differ from the one the server uses. A response of `default` does not reset your selection. Check speed and billing separately. See OpenAI's [Fast](https://developers.openai.com/api/docs/guides/fast-mode) and [Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode) guides.

## Requirements

Node.js 22.19 or later, Pi 1.0.0 or later, and access to a [supported model](#supported-models-and-payloads).

## Quick start

`@buyong/pi-codex` already includes Fast Mode. For a standalone installation:

```sh
pi install npm:@buyong/pi-codex-fast-mode
pi list
pi
```

1. Pick a Fast-compatible model with `/model`.
2. Run `/codex-fast session fast` to try Fast without saving a preference.
3. Send a short prompt, for example:

```text
Reply with READY only. Do not use tools.
```

Run `/codex-fast status`. For a supported request, **Request enabled** appears and **Last payload injection** shows `priority`. Run `/codex-fast session clear` to return to saved settings.

## Select a tier

Open `/codex-fast` to change the session, a model or the global default. The model list shows eligible models in `/scoped-models`, or all eligible models if no scope is set. Reopen the picker after changing scope. Hidden models keep their settings.

- **↑/↓** selects a row. **←/→** or **Tab/Shift+Tab** selects a speed. `×` marks an unavailable speed; `global` means the model inherits the default.
- **Enter** applies the choice. **R** clears a session or model override. **Esc** discards unapplied changes and closes the picker.

In RPC mode, select the scope first, then the speed. Commands with arguments also work without a UI. Changes wait until the agent is idle.

Replace `<speed>` with `standard`, `fast` or `ultrafast`.

| Command | Behavior |
| --- | --- |
| `/codex-fast session <speed>` | Override speed for this session only |
| `/codex-fast session clear` | Clear the session override |
| `/codex-fast speed <speed>` | Set global speed without changing model overrides |
| `/codex-fast model <provider/id> <speed>` | Set a supported speed for one model |
| `/codex-fast model <provider/id> inherit` | Use global speed for that model |
| `/codex-fast on` / `off` | Set global Fast / Standard |
| `/codex-fast fast on` / `fast off` | Enable global Fast, or disable it only if selected |
| `/codex-fast ultrafast on` / `ultrafast off` | Enable global Ultrafast, or disable it only if selected |
| `/codex-fast status` | Show current settings and the last request change without calling the model |

Use a full model key such as `openai-codex/gpt-6.1-sol`. Starting Pi with `--fast` sets a temporary global default. A model override still takes precedence.

Session speed survives model switches but clears on exit, `/new`, `/resume`, `/fork` or `/reload`. The footer shows `· session` while it applies. If the model does not support your choice, Fast Mode keeps it and sends the request unchanged.

## Settings and persistence

| Location | Path |
| --- | --- |
| Global | `<agentDir>/codex-fast-mode/settings.json` |
| Project | `<cwd>/.pi/codex-fast-mode/settings.json` |

The agent directory defaults to `~/.pi/agent`. Override it with `PI_CODING_AGENT_DIR`. Changes go to the project file if it exists, otherwise to the global file. Session speed is never saved.

```json
{
  "serviceTier": "standard",
  "modelServiceTiers": {
    "openai-codex/gpt-6.1-sol": "ultrafast",
    "openai-codex/gpt-6-astra": "fast"
  },
  "persistState": true,
  "notifyOnModelSwitch": true
}
```

| Setting | Default | Behavior |
| --- | --- | --- |
| `serviceTier` | `"standard"` | Global speed: `standard`, `fast` or `ultrafast` |
| `modelServiceTiers` | `{}` | Speed per `provider/id`; `null` restores inheritance |
| `persistState` | `true` | Set to `false` to keep changes in memory |
| `notifyOnModelSwitch` | `true` | Notify when a model switch changes activation |
| `supportedModels` | Unset | Exact model keys that replace the Fast catalog and fallback list. `[]` disables Fast, not Ultrafast. |

Project values override global values for the same setting or model ID. A model override in the global file still beats the project's default speed. Set that model to `null` in the project file to inherit the default instead.

Run `/reload` after editing the files. If a file cannot be loaded, Fast Mode uses defaults and keeps changes in memory. Failed saves restore the previous choice.

## Supported models and payloads

At session start, Fast Mode checks the OpenAI catalog for `priority` (Fast) and `ultrafast` support. It tries [Codex](https://chatgpt.com/backend-api/codex/models) with your Pi login, then the OpenAI provider's [models endpoint](https://api.openai.com/v1/models).

Offline, on failure or after five seconds, it uses the cached tiers in `<agentDir>/codex-fast-mode/service-tiers.json`. For models missing from the catalog or cache, it uses these defaults:

| Provider | Built-in Fast model IDs | Built-in Ultrafast model IDs |
| --- | --- | --- |
| `openai` | `gpt-5.4`, `gpt-5.5`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna` | `gpt-6-astra`, `gpt-6.1-sol` |
| `openai-codex` | `gpt-5.5`, `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` | `gpt-6-astra`, `gpt-6.1-sol` |

Ultrafast also requires one of these routes:

| Provider and API | Authentication | Default endpoint |
| --- | --- | --- |
| `openai` / `openai-responses` | API key or ChatGPT OAuth | `https://api.openai.com/v1` or `https://us.api.openai.com/v1`. For `gpt-6.1-sol` only, also `https://eu.api.openai.com/v1`. |
| `openai-codex` / `openai-codex-responses` | OAuth | `https://chatgpt.com/backend-api`, optionally ending in `/codex` or `/codex/responses` |

Use HTTPS on port 443, without URL credentials, query or fragment. A trailing slash is optional.

| Selection | Injected `service_tier` |
| --- | --- |
| Initial Standard with no explicit preference | No field added |
| Explicit session or saved global/model Standard | `"default"` on models that support Fast or Ultrafast |
| Fast | `"priority"` on Fast-supported models |
| Ultrafast | `"ultrafast"` when its checks pass |
| Accelerated preference on an unsupported model | No field added; preference retained |

Fast Mode sets `service_tier` only when the payload's `model` matches the request model. Hive workers use their own model's settings without changing the parent session's status.

[Sol request and response example](https://github.com/buYoung/pi-codex-auto-review/blob/master/docs/testing/ultrafast-sol.ko.md) (Korean)

## When the selected tier is not active

| Symptom | What to check |
| --- | --- |
| Preference retained but inactive | Check model support and any `supportedModels` override. |
| Saved speed has no effect | Check `/codex-fast status`. Clear the session override first, then check the model override. |
| Model speed rejected | Check the model ID and [route requirements](#supported-models-and-payloads). The previous setting stays in effect. |
| No field added | Check the payload model ID and whether Standard was selected explicitly. |
| Settings error | Check the reported file path. If another process is saving, retry after it finishes. |

## Migrating from 0.1.0 commands

Replace `/openai-tier` and `/openai-settings` with `/codex-fast`. Existing settings still load. Within each file, `serviceTier` takes precedence over the legacy booleans `desiredActive`, `active` and `fast.enabled`, in that order.

## Build and load from source

Run from the [pi-packages](https://github.com/buYoung/pi-packages) repository root:

```sh
pnpm install
pnpm --filter @buyong/pi-codex-fast-mode build
pnpm --filter @buyong/pi-codex-fast-mode exec pi -ne -e ./dist/index.js
```

This loads Fast Mode for one invocation. Rebuild after source edits. To verify without calling a model, run `/codex-fast session fast`, then `/codex-fast status`. After `/codex-fast session clear`, the status should show `Session speed: not set`.

The [repository release process](https://github.com/buYoung/pi-packages/blob/main/docs/releasing.md) describes release preparation.

## License

[Apache-2.0](LICENSE)
