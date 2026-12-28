# @buyong/pi-hive

[한국어](README.ko.md)

Use Pi Hive to divide work among Pi workers, verify their results, or save a correction as a project rule. It runs without `pi-subagents`.

## Install

Requirements: Node.js 22.19 or later, Pi 1.10 or later, and a model that supports tool calls.

**From npm:**

```sh
pi install npm:@buyong/pi-hive
```

**From source:** Run these commands from the repository root. Pi loads the extension from this checkout, so keep it in place.

```sh
pnpm install --frozen-lockfile
pnpm --filter @buyong/redact build
pi install "$PWD/apps/pi-hive"
```

## Try Boost

Open Pi in a trusted project, or run `/reload` in an existing session.

```text
/boost Trace how this project loads its configuration. Cite the files without editing them.
```

The main model can answer directly or delegate the task. For delegated work, separate workers produce, review and verify the result. Boost runs up to four rounds and can dispatch up to eight workers at once. Each makes separate model requests.

- **Investigation:** The verifier rechecks the sources and ranges the workers read.
- **Coding:** The verifier reads every changed file in full after the last edit. Specifying files limits access to those paths and disables the shell. Otherwise, workers can run only the exact checks authorized at dispatch.

Boost returns `BLOCKED` if a source changes during investigation, a write or check fails without a successful retry, or the verifier lacks evidence.

## Choose a workflow

| Command | When to use it |
| --- | --- |
| `/boost <task>` | Investigate a question or make a code change with independent verification. |
| `/swarm <task>` | Coordinate parallel workers on a shared board. Specify which files each worker may edit. |
| `/teamwork <task>` | Review a brief before specialists start. Use `/teamwork [skip-interview] <task>` to send the original request as written. |
| `/learn [focus]` | Turn a correction from the conversation into a project instruction or skill. |

In the interactive terminal you can also ask for Boost or Swarm by name. The main model can start one task per user message while Hive is idle. Boost uses the model's assignment and your original constraints. Swarm starts after the current turn. These shortcuts require `boost_start` or `swarm_start`; Teamwork always requires `/teamwork`.

### Teamwork checks

Coding tasks split work by file, run the build and tests, then get an independent review. Read-only research skips implementation and build checks. Failed checks or changes to reviewed files block delivery.

- Document reviewers read every assigned line.
- Lean proofs require a state manager. The author runs `state_manager_bin claim_next` before writing, and a reviewer checks the proof with `lean` or `lake env lean`.
- Optimization requires an independent evaluator. It compares a single candidate file with the baseline using the same commands and inputs.

### Apply a Learn proposal

Learn runs in the current conversation. The main model summarizes the change, the reason and the target files, and saves the full proposal to `learning_proposal.md`. To read it, press **Ctrl+O** to expand the `Learn proposal` row, or open the path in the reply.

Reply with corrections to revise the proposal, or approve it to update the project files. Then run `/reload`. Until you reply, Hive blocks `edit` and `write`. The model is told not to change files through the shell, but Hive does not enforce that.

## Inspect live and completed workers

In Pi's fullscreen terminal, **Alt+W** opens the active run or Swarm board, or the most recent one when idle. Click a Boost or Teamwork run in the transcript to reopen it, even after `/resume`. Closing the viewer does not stop the run.

| Action | Controls |
| --- | --- |
| Select a worker or scroll | Click a row, use the wheel, or press **Tab** to switch panes and **↑/↓** to navigate |
| Zoom or restore | Click the selected row again, **Enter** or **z** |
| Switch workers while zoomed / switch runs | `[` and `]` / `<` and `>` |
| Expand or collapse steps | Click a step, or use **Ctrl+O** for all steps |
| Follow live updates / go back | **f** / **Esc** |

## Inspect a swarm

Open the board with `/swarm` or `/swarm board`. For one channel, use `/swarm board --channel <name>`. Click a worker above the editor to open its history.

Press **v** for an overview. Use **Tab** or **Shift+Tab** to switch panes, **↑/↓** to navigate, **z** to zoom and **Esc** to go back.

- **Posts:** **Enter** toggles the message pane, **Space** expands a post, and **f** follows new posts. Press **p** to filter by author or mention, **Esc** to clear.
- **Message:** `[` and `]` select adjacent posts.
- **Roster:** **Enter** toggles details. Press **o** for a local worker's history and **Ctrl+O** to toggle all steps.

To terminate a worker you manage, press **Shift+K** in the roster or history, then **y** to confirm or **n** to cancel. Its helpers keep running and report to the next live manager.

## Join or resume a swarm

1. Before the coordinator posts `[done]`, ask Pi for the board ID from `swarm_run` with `action: "status"`.
2. In another Pi session with the same working directory and Pi agent directory, run `/swarm join <board-id>`. Up to 32 members besides the coordinator can join.

After `[done]`, workers wait and new members cannot join. In the coordinator session, use `/swarm @name <task>` for a follow-up. After an interruption, check existing edits before resuming.

`/swarm stop` disconnects the current session from an active board. It does not undo file changes.

## Worker models

Open `/hive-model`, choose **Project** or **Global** under **Scope**, then press **Enter** on **Default** or a role. Search by model name, ID or provider. The picker uses `/scoped-models`, or the current model if no scope is set. **Inherit** clears an override.

Project settings take precedence over global settings. Within a scope, a role overrides **Default**. Teamwork's **Checks** role falls back to **Review**. The default thinking level comes from `--models`, then Pi's per-model setting, then the session.

On Gemini 4 Neon, Teamwork may use Hydrogen for routing and document review. To use Neon only, start Pi with `--models google-ai-ultra/gemini-4-neon`.

## Worker extensions

Workers receive project instructions and their own list of permitted Pi and MCP tools. `tool_search` loads tools for that worker only.

- **Access:** Unrestricted writers can use general package tools. Reviewers and workers assigned specific files can run read-only queries. Separate worktrees, clones and file-limited Boost runs cannot use tools bound to the parent checkout.
- **Interaction:** Hive blocks tools such as `ask_user_question` and external agent launches for workers and the coordinator, including nested Pi calls. This does not block the Teamwork interview, Pi approvals or delegation within Hive.
- **State:** Each worker has its own `@capdiem/pi-todo` or `@juicesharp/rpiv-todo` list. Other extensions may share parent state. Workers cannot manage the parent's background jobs.
- **Codex:** Fast Mode applies to supported worker models. When `image_gen` is active, writers can generate images and receive the saved path. References must be readable workspace files, not images from the parent conversation. **Image calls may incur charges.**

## Execution and storage

Workers share the checkout by default. Forking a conversation does not isolate files.

- **Existing worktree:** Give Pi its path. Hive does not create worktrees, so prepare one before starting Teamwork.
- **Swarm:** Workers are read-only unless assigned exclusive project-relative paths in `files`. Only the coordinator runs shell checks in shared checkouts.
- **Isolated Swarm copies:** `share` and `branch` start at committed HEAD. Unless you prohibit shell use, the coordinator can enable checks with `allowChecks: true` and restrict them to exact commands in `checks`. Ask the coordinator to review changes with `action: "diff"` and integrate them before terminating the worker. Termination deletes the copy.

Use only trusted extensions. File restrictions apply to `edit` and `write`, not to arbitrary shell or extension code. If Pi lacks `grep`, `find` or `ls`, Hive supplies read-only alternatives confined to the worker's directory.

Hive stores conversations, proposals, reports, working copies and the SQLite board under `<agentDir>/hive`. Long conversations retain their history on disk even when older messages drop out of model requests. Channels filter delivery, not access. Keep secrets off the board.

Workers use `@buyong/redact` by default. For custom rules, enable masking in `@buyong/pi-redact` 0.2.6 or later in the same session. Swarm masks notifications using the recipient's rules.

## Verify a source checkout

From the repository root, after installing dependencies and building `@buyong/redact`:

```sh
pnpm --filter @buyong/pi-hive lint
pnpm --filter @buyong/pi-hive typecheck
pnpm --filter @buyong/pi-hive test:unit
```

These checks do not require model credentials. To check the board in Pi with a configured model, try the following request and press **Alt+W** to see both workers and their posts.

```text
/swarm Ask one worker to summarize README.md and another to check its links. Do not edit files.
```

[License](LICENSE) · [Changelog](CHANGELOG.md)
