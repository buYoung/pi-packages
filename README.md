# pi-packages

**English** | [한국어](README.ko.md)

Extensions and libraries for the [Pi coding agent](https://pi.dev). Each package is versioned and published independently on npm.

## Packages

### Pi extensions

| Package | Description |
| --- | --- |
| [`@buyong/pi-claude-bridge`](apps/pi-claude-bridge) | Claude model provider via Claude Code and the Agent SDK |
| [`@buyong/pi-devin`](apps/pi-devin) | Unofficial provider for Devin models |
| [`@buyong/pi-ollama-cloud`](apps/pi-ollama-cloud) | Ollama Cloud provider, web tools, and usage reports |
| [`@buyong/pi-refuseless`](apps/pi-refuseless) | Refuseless model provider with API-key login |
| [`@buyong/pi-hive`](apps/pi-hive) | Boost and Teamwork delegation, a local Swarm board, and reviewable Learn proposals |
| [`@buyong/pi-audio-input`](apps/pi-audio-input) | Audio input for GPT-6.3 Astra and Gemini (Pi 1.10.0+) |
| [`@buyong/pi-background-exec`](apps/pi-background-exec) | Background shell jobs that wake the agent on completion, with Herdr status support |
| [`@buyong/pi-mcp-adapter`](apps/pi-mcp-adapter) | MCP adapter with configurable output limits and tool `_meta` support (Pi 1.4.0+) |
| [`@buyong/pi-codex`](apps/pi-codex) | Six Codex extensions and the `imagegen` skill (Pi 1.10.0+) |
| [`@buyong/pi-codex-auto-review`](apps/pi-codex-auto-review) | Automatic execution approval review inspired by Codex's "Approve for me" |
| [`@buyong/pi-codex-computer-use`](apps/pi-codex-computer-use) | Codex Computer Use and Browser Use via the Codex Desktop runtime |
| [`@buyong/pi-codex-fast-mode`](apps/pi-codex-fast-mode) | OpenAI Fast and Ultrafast service tiers |
| [`@buyong/pi-codex-image-gen`](apps/pi-codex-image-gen) | Codex-compatible `image_gen` tool and `imagegen` skill |
| [`@buyong/pi-codex-memory`](apps/pi-codex-memory) | Codex memory v2 extraction, consolidation, and recall (Pi 1.4.0+) |
| [`@buyong/pi-codex-persistent`](apps/pi-codex-persistent) | `/persistent` for long-running tasks with GPT-6.3 Astra (Pi 1.10.0+) |
| [`@buyong/pi-redact`](apps/pi-redact) | Masks credentials and private keys in tool results and model requests |

### Libraries

Node.js libraries published to npm (not Pi extensions).

| Package | Description |
| --- | --- |
| [`@buyong/redact`](packages/redact) | Credential, private-key, and opt-in PII masking library for Node.js |

## Installation

Install any Pi extension from npm:

```sh
pi install npm:@buyong/pi-codex
```

`pi install git:` cannot install an individual package from this monorepo. Check each package's README for requirements and setup.

## Development

Requires Node.js 22.19+ and pnpm.

```sh
pnpm install
pnpm build
pnpm check
pi -e ./apps/pi-ollama-cloud   # load an extension in Pi for one session
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for workspace conventions and PR guidelines, and [docs/releasing.md](docs/releasing.md) for CI and releases.

## License

The repository root is licensed under the [MIT License](LICENSE). Individual packages carry their own `LICENSE` (and `NOTICE`, where applicable):

- **MIT:** `pi-claude-bridge`, `pi-devin`, `pi-hive`, `pi-mcp-adapter`, `pi-ollama-cloud`, `pi-refuseless`, `typescript-config`
- **Apache-2.0:** `pi-audio-input`, `pi-background-exec`, `pi-codex`, `pi-codex-auto-review`, `pi-codex-computer-use`, `pi-codex-fast-mode`, `pi-codex-image-gen`, `pi-codex-memory`, `pi-codex-persistent`, `pi-redact`, `redact`
