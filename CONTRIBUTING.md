# Contributing to pi-packages

**English** | [한국어](CONTRIBUTING.ko.md)

Thanks for your interest in contributing to `pi-packages`. This repository is a pnpm + Turborepo monorepo of independently versioned Pi extensions (`apps/*`) and shared packages (`packages/*`).

## Before you start

- Check existing [issues](https://github.com/buYoung/pi-packages/issues) and [pull requests](https://github.com/buYoung/pi-packages/pulls) to avoid duplicate work.
- For larger changes or new features, open an issue first to agree on scope and behavior.
- Keep pull requests focused on one change or package when possible.

## Development setup

Requires Node.js 22.19 or later and pnpm (see `packageManager` in [`package.json`](package.json)).

```bash
pnpm install
```

### Common commands

```bash
pnpm check                                       # typecheck and lint every package (builds workspace dependencies first)
pnpm build                                       # build packages that ship dist/ (pi-codex family, pi-devin, pi-redact, redact)
pnpm format                                      # format supported files with Biome
pnpm --filter <package> run --if-present test:unit
pi -e ./apps/<folder>                            # load an app directly in Pi for one session
```

When running scripts for a single package directly, build its workspace dependencies first if it depends on another workspace package (for example, `pi-codex-auto-review`, `pi-codex-memory`, and `pi-redact` use the built `@buyong/redact`):

```bash
pnpm --filter "<package>..." run --if-present build
```

Packages that ship compiled `dist/` files (the `pi-codex` family, `pi-devin`, `pi-redact`, and `packages/redact`) must be built before testing or loading them in Pi.

## Repository conventions

- **Package guidance:** Check the affected package's `README.md` (and `AGENTS.md`, if present) for package-specific rules and verification steps.
- **Pi host dependencies:** Declare Pi host packages (`@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `@sinclair/typebox`) in `peerDependencies` (`"*"`) and `devDependencies` (via the workspace catalog) as needed. Never add them to `dependencies`.
- **Shared state:** Pi loads each installed package under its own module root, so code in `packages/` should not rely on module-level shared state across apps.
- **Strings and comments:** Keep user-facing strings, UI labels, error messages, CLI output, and code comments in English (Korean test inputs and language-specific data are exceptions).
- **Versions and changelogs:** Maintainers handle versioning and publishing with `pnpm release`. Please do not bump versions in `package.json`. Adding changelog entries (`CHANGELOG.md` and `CHANGELOG.ko.md`) is optional unless requested.

## Pull requests

1. Branch from `main` and keep changes scoped to the issue or feature.
2. Add or update tests for behavior changes and bug fixes where the package has a test suite.
3. Run `pnpm check` and the affected package's `test:unit` (plus `build` if it ships `dist/`).
4. Open a pull request against `main`, link any related issue (for example, `Fixes #123`), and summarize how you verified the change.

Shared CI (`.github/workflows/pi-packages.yml`) automatically builds, packs, lints, type-checks, and runs unit tests for every changed public package.
