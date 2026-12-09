# Releasing

**English** | [한국어](releasing.ko.md)

Release and CI workflow for public packages in `pi-packages`.

## Shared CI

[`.github/workflows/pi-packages.yml`](../.github/workflows/pi-packages.yml) runs CI and npm publishing for public packages: non-private `apps/*` packages with a `pi` manifest, and non-private `packages/*` packages (currently `@buyong/redact`).

- On pull requests and pushes to `main`, CI builds, packs, lints, type-checks, and runs unit tests for each changed public package.
- Changes to the lockfile, workspace catalog, shared code, shared check settings, or the workflow verify every public package.
- Changes affecting `pi-codex-auto-review` (or `pi-codex` releases) also run macOS and Windows checks; changes affecting `pi-ollama-cloud` also run a latest-Pi compatibility check.
- When a commit pushed to `main` carries a package release tag (as after `pnpm release`), the `main` run skips that package because the tag run checks it.
- Manual (`workflow_dispatch`) runs verify only and never publish.

## Prerequisites

- Release from `main` tracking `origin/main`, with clean tracked files and a clean Git index.
- Set `repository.url` in `package.json` to `buYoung/pi-packages`, and configure npm Trusted Publishing for `buYoung/pi-packages` with workflow `pi-packages.yml`.
- Release dependencies before dependents:
  - `@buyong/redact` before `@buyong/pi-codex-auto-review`, `@buyong/pi-codex-memory`, and `@buyong/pi-redact`
  - Changed Codex component packages before `@buyong/pi-codex`
- Sign in to the Claude Code `claude` CLI to auto-draft missing changelog entries. If it is unavailable or drafting fails, existing changelog files are untouched and the release can proceed only when both unreleased sections already pair.

## Release flow

1. Run `pnpm release` at the repository root and choose a package.
2. `claude -p` (Sonnet, medium effort) drafts missing entries from commits since the last release tag and, after confirmation, adds them to the unreleased sections of `CHANGELOG.md` and `CHANGELOG.ko.md`. If there are no user-visible changes and both unreleased sections are empty, the draft uses `Other bug fixes` under `### Fixed` (`기타 버그 수정` under `### 해결된 것`).
3. Both unreleased sections must pair before selecting a version: entries belong under `### New`, `### Improved`, `### Fixed`, or `### Removed` (`### 새로워진 것`, `### 달라진 것`, `### 해결된 것`, `### 제거된 것`), with matching subsections and entry counts across both files.
4. Select the version and confirm the commit, tag, and push individually. Canceling stops the remaining steps while leaving local changes in place.

For non-interactive previews (such as from coding agents):

```bash
pnpm release:dry-run --app <folder> --version <version|patch|minor|...>
```

`<folder>` is the package directory name (for example, `pi-codex` or `redact`). The command modifies nothing and outputs JSON with `ready`, `blockers`, and the planned Git commands. Pass `--checks` to also run pre-release checks.

Shared release scripts live in [`scripts/release/`](../scripts/release/), and per-package settings live in each package's `.release-it.json`.

## Tag publishing

Pushing a `<folder>-v<version>` tag verifies, packs, and publishes only that package. Folder names must be unique across `apps/` and `packages/`.

Publishing requires:

- `package.json` version matching the tag
- A matching version entry in both `CHANGELOG.md` and `CHANGELOG.ko.md` (both are included in the GitHub Release body)
- Matching `repository.url` and npm Trusted Publisher configuration

## Package-specific notes

- **Codex packages and `@buyong/redact`:** Publish compiled `dist/` output. `@buyong/pi-codex` bundles its five component extensions via `bundleDependencies` from workspace code at the bundle's release tag and is packed in CI with `pnpm pack --config.node-linker=hoisted`. Release changed components before `@buyong/pi-codex`, and release `@buyong/redact` before consumers that install it from npm (`pnpm release` and dry-run block if the required version is not yet on npm).
- **`@buyong/pi-claude-bridge`:** No automatic upstream sync; follow the [upstream update guide](../apps/pi-claude-bridge/docs/upstream.md) (Korean).
- **`@buyong/pi-ollama-cloud`:** For generated data updates and release specifics, see the [maintenance guide](../apps/pi-ollama-cloud/docs/maintaining.md) (Korean).
