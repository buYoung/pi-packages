# @buyong/pi-codex

**English** | [한국어](README.ko.md)

This package bundles six Codex extensions and the `imagegen` skill. If you need only one extension, use its link below to install it separately.

## Before installing

Use Node.js 22.19+ and Pi 1.10.0+ with a configured model and provider.

| Feature | Additional requirement | Initial state without saved settings |
| --- | --- | --- |
| [Automatic review](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-auto-review/README.md) | Model access for automatic review, or user confirmation for calls needing approval | **Approve for me**; not an OS sandbox |
| [Computer Use](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-computer-use/README.md) | Installed Codex Desktop runtime; Browser Use in Chrome also needs the ChatGPT Chrome extension and its native messaging host. Checked live on macOS; Windows is unverified; Linux is unsupported. | Computer Use and Browser Use both on, so the extension can start the Desktop runtime; turn them off with `/computer-use` |
| [Fast mode](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-fast-mode/README.md) | An `openai` or `openai-codex` model in Fast mode's allowlist; Ultrafast has extra authentication and endpoint requirements | Standard; no acceleration selected |
| [Image generation](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-image-gen/README.md) | Pi's `openai-codex` subscription login | Tool and skill hidden without login |
| [Memory v2](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-memory/README.md) | Pi 1.4.0; explicitly selected extraction/consolidation models | Repository-scoped recall, shared across its worktrees; generation off until enabled in `/codex-memory` |
| [Persistent mode](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-persistent/README.md) | GPT-6.3 Astra (Codex login or OpenAI API key) | Off |

If you already use any of these extensions, [remove the individual copies](#switch-from-individual-packages) before loading the bundle. Otherwise, Pi can register the same tools and commands twice.

## Install a published release

```sh
pi install npm:@buyong/pi-codex
pi list
pi
```

`pi list` shows `npm:@buyong/pi-codex` and its installed path under `User packages:`. `pi` then starts a session with the bundle loaded; continue with [Confirm setup before running feature tasks](#confirm-setup-before-running-feature-tasks).

An unversioned source selects the latest published release; append `@<version>` to pin one. To install for the current project only, add `--local` (`pi install --local npm:@buyong/pi-codex`); this requires project trust, and `pi list` shows the entry under `Project packages:`. The version in a repository checkout may not be on npm yet. To run unreleased changes, [build and load from source](#build-and-load-from-source).

## Switch from individual packages

1. Run `pi list` to see which of the individual packages below you have installed.
2. For each one, use the source shown by `pi list` with `pi remove <source>` or, for a project install, `pi remove --local <source>`.
3. Install the bundle and restart Pi. Your extension settings stay in place.

Individual packages: `@buyong/pi-codex-auto-review`, `@buyong/pi-codex-computer-use`, `@buyong/pi-codex-fast-mode`, `@buyong/pi-codex-image-gen`, `@buyong/pi-codex-memory`, `@buyong/pi-codex-persistent`.

## Confirm setup before running feature tasks

Inside Pi, configure conversation access with `/login` if needed. Then run `/approve` and choose **Approve for me** or **Ask for approval**. To try a bounded approval-review task, send:

```text
Use bash to run exactly node --version and report the result. Do not install anything or change files.
```

Under the default policy, the command requires review. A successful run reports the installed Node.js version; custom rules and saved approvals can change the route. Automatic review makes additional model calls.

Configure other features separately:

| Goal | Entry point | What to do and check |
| --- | --- | --- |
| Operate apps or Chrome | `/computer-use-check`, then `/computer-use` | Resolve missing prerequisites and keep on only the features you need: Computer Use, Browser Use, or both (both are on initially). A connected runtime exposes `mcp__cua_repl__js`; runtime approval governs app/origin access. |
| Request a faster service tier | `/codex-fast`, then `/codex-fast status` | Select a tier, then check both the selected tier and whether it is active for the current model. The status shows the tier added to the last request, which does not confirm how the server processed or billed it. |
| Generate an image | `/login openai-codex`, then `/codex-imagen` | Sign in, choose an image model, and ask Pi to use `image_gen`. The result includes the image. The extension also tries to save a PNG under `<agentDir>/generated_images/`; a failed save does not remove the image from the result. |
| Run a long task with GPT-6.3 Astra | `/persistent on` | Wait for `Persistent mode on.`, then send your task. [Example and how to stop](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-persistent/README.md#use-persistent-mode) |

If you do not use Computer Use, turn off both Computer Use and Browser Use in `/computer-use`. Choosing a service tier or image model does not switch the conversation model; tier activation still depends on the conversation model's compatibility. Existing saved preferences override the initial states in the [Before installing](#before-installing) table.

Use `/codex-memory` to manage notes, choose models and budgets, and enable background memory generation. `/codex-memory status` does not call a model. Use `repositories` to manage explicitly confirmed reads of other repositories, and `legacy` to selectively import old cwd memories; neither automatically merges scopes. Generation sends masked session copies to the selected providers and uses their billing or subscription quotas.

The component guides also cover `/approve-model`, `/approve retry`, the `/codex-fast` subcommands, settings files, and failures. Follow them before granting persistent app permissions or using a paid service tier.

## Protected startup is a separate choice

Normal Pi extension discovery can continue after an extension fails to load. Installing the bundle is therefore **not** a guarantee that execution starts with approval controls ready.

If that guarantee is required, use the [automatic-review guarded CLI or SDK](https://github.com/buYoung/pi-packages/blob/main/apps/pi-codex-auto-review/docs/usage.md#run-with-protected-startup). It already includes automatic review and disables extension discovery. Load the other components you need one by one with its `--extension` option (SDK: `trustedExtensionPaths`), passing each component's entry file inside the bundle, such as `<bundle path>/node_modules/@buyong/pi-codex-fast-mode/dist/index.js`; `pi list` shows the bundle path. Do not pass the whole bundle, because that loads a second automatic-review extension. Approved commands still run with host permissions, not an OS sandbox.

## Build and load from source

Run from the [pi-packages](https://github.com/buYoung/pi-packages) repository root:

```sh
pnpm install
pnpm --filter "@buyong/pi-codex..." build
pi -ne -e ./apps/pi-codex
```

The build first builds the components, then stages their publishable files and runtime dependencies inside the bundle. `-ne` disables automatic extension discovery, and `-e` loads this package for this run only, without saving it to Pi's settings. Desktop prerequisites and subscription login still apply.

Rebuild after changing a component: the bundle loads its staged copies, not the component source directories.

## Package contents and release order (maintainers)

Packing resolves `workspace:*` to each extension's version and includes the packages in `bundleDependencies`. `pi.extensions` and `pi.skills` point to the original entry points and skill directory. The archive excludes development dependencies, Pi host packages, and the private Codex runtime.

Release changed components first, then the bundle. The bundle packs each component from this repository at the bundle's release tag, so an unreleased component change would ship inside the bundle under that component's current version. See the [repository release process](https://github.com/buYoung/pi-packages/blob/main/docs/releasing.md) for releases and package-specific Trusted Publishing.

## License

[Apache-2.0](LICENSE), included as `LICENSE` in the npm archive. Included dependencies retain their own licenses and attribution notices.
