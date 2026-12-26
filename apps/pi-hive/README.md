# @buyong/pi-hive

[한국어](README.ko.md)

Run a task with independent Pi workers, coordinate a local team, or turn a correction into a project rule. Pi Hive runs through the Pi SDK without pi-subagents.

## Install

Use Node.js 22.19 or later, Pi 1.10 and a model that supports tool calls. Choose one installation method.

**From npm (after publication):**

```sh
pi install npm:@buyong/pi-hive
```

**From source:** With pnpm installed, run these commands from the repository root. Keep this checkout in place while Pi uses it.

```sh
pnpm install --frozen-lockfile
pnpm --filter @buyong/redact build
pi install "$PWD/apps/pi-hive"
```

## Try Boost

Start Pi in a trusted project or run `/reload` in an existing session. Ask Pi to investigate without editing files:

```text
/boost Trace how this project loads its configuration. Cite the files without editing them.
```

Pi should report which files it checked and how configuration loads. The main model can answer directly or delegate coding or investigation. For delegated work, `WorkerL0` orchestrates a first pass, `ImprovementWorker` refines it and a verifier checks the result. On multi-file or multi-area tasks, `WorkerL0` fans out 2–8 parallel sub-workers per wave via `dispatch_workers` (coding sub-workers get strictly disjoint file ownership and may run only the exact permitted `checks` commands when provided; investigation sub-workers run read-only). On multi-file coding runs, `ImprovementWorker` dispatches parallel read-only adversarial critics before fixing defects. The coordinator can retry with new workers for up to four rounds. Each worker makes separate model requests.

Boost requires the verifier to read every changed file in full after the last edit. For investigations, the verifier must recheck each source and cover the ranges the workers read. Boost returns `BLOCKED` if a source file changes during the investigation, a write or check fails without a successful retry, or the verifier cannot inspect the required evidence.

The main model passes file restrictions and permitted checks to `boost_run`. A file list limits workers to those paths and disables shell access. Otherwise, coding workers can run only the exact commands listed at dispatch, subject to Pi's tool permissions.

## Choose a workflow

- **`/swarm <task>`** starts a local team. List the files each worker may edit. Workers are read-only unless the coordinator assigns individual project-relative paths in `files`. Workers sharing a checkout cannot own the same file. On shared `inherit` or `worktree` checkouts, only the coordinator runs shell checks. On isolated `share` or `branch` copies, the coordinator may enable `allowChecks: true` (optionally limited to an exact `checks` command allowlist) unless the user's request forbids shell use (`forbidsShell`). Use `swarm_run` with `action: "diff"` to inspect an isolated copy's git status, commits and diff before landing changes into the main checkout, killing the worker or posting `[done]`. A zero-token stall watchdog automatically re-wakes missed mentions or orphaned workers and alerts `@coordinator` if an open board goes idle.
- **`/learn [focus]`** proposes a change to a project instruction file or skill based on recent conversation. For an existing file, Learn replaces a unique excerpt or appends a new item. If the excerpt is missing or ambiguous, no change is applied. Review the diff, then choose **Reject**, **Edit** or **Apply**. Without an interactive UI, only the proposal is saved. Learn only edits UTF-8 files. It checks both project skill directories (`.pi/skills` and `.agents/skills`) and validates the skill's YAML before applying. If the file or the active rule path changed during review, start again. Run `/reload` after applying.
- **`/teamwork <task>`** asks you to approve a brief before dispatch. Use `/teamwork [skip-interview] <task>` to submit the original request directly. For coding tasks, the general workflow separates specification, multi-wave parallel implementation on disjoint files, and two-gate verification (Gate 1 runs canonical build and tests; Gate 2 runs independent code review and empirical edge-case probing). For pure non-coding investigation, architecture review or audit tasks (`"mode": "research"`), it skips file edits and Gate 1 checks to run parallel read-only researchers followed by independent Gate 2 verification and synthesis. Teamwork blocks delivery if checks fail or the reviewed files change.
  - Document reviewers must read every assigned line.
  - Lean requires `state_manager_bin claim_next` before writing the proof and an independent `lean` or `lake env lean` check of the result.
  - Optimization compares one candidate file against the baseline using the same benchmark commands and workload. The package does not install a state manager or benchmark evaluator.

In Pi's interactive UI, the main model can also start Boost or Swarm when your latest message names it, as in “use boost to …” or “use swarm to …”. The message must contain the word `boost` or `swarm`, in any letter case; otherwise the model cannot start either. It can start one per message and none while another Boost, Teamwork, Learn or Swarm task is active. Boost then runs like `/boost`: the model chooses coding or investigation, file restrictions and permitted checks, and workers treat the model's task description as the whole task and read your message only for its constraints, such as files or commands you ruled out. Swarm starts after the current turn ends, then works like `/swarm`, including the board, **Alt+W** and follow-up requests. The model uses the `boost_start` and `swarm_start` tools, which are unavailable in RPC, JSON and print modes, in Hive workers and when your Pi tool selection excludes them. Only `/teamwork` starts Teamwork.

## Inspect live and completed workers

While Boost or Teamwork runs in Pi's fullscreen TUI, a compact **live worker widget** appears above the editor and the **Boost/Teamwork tool card** shows active workers. Click any worker row or the run header (or press **Alt+W**) to open the live worker viewer without interrupting the run. Completed runs stay clickable in the transcript and across `/resume` via persisted `hive-run` session entries.

- **Mouse:** Click a worker row in the roster to inspect its live trajectory, double-click (or click again) to zoom, click a trajectory step to expand or collapse it, and scroll either pane with the mouse wheel.
- **Keyboard:** **Tab** switches between Roster and Trajectory, **↑/↓** navigates or scrolls, **Enter** / **z** toggles zoom, `[` and `]` switch workers while zoomed, `<` and `>` switch between runs in the session, **Ctrl+O** expands or collapses all steps, **f** toggles live tail following, and **Esc** returns or closes (without aborting the active run).

**Alt+W** opens whichever workflow is active (Boost, Teamwork or Swarm), or the most recent run/board when idle.

## Inspect a swarm

While a Swarm is active in Pi's fullscreen TUI, a clickable **live Swarm widget** appears above the editor; click the header to open the board or click a worker row to jump straight into its live trajectory. You can also open the current or most recent board with `/swarm`, `/swarm board` or **Alt+W**. The board shows the roster, posts and selected message together and supports mouse clicks and wheel scrolling in fullscreen mode. Press **v** to toggle **Overview** mode (showing swarm status, totals, member states, isolated workspaces and recent milestone posts; click a worker row to open its trajectory). **Tab** cycles from Posts to Message to Roster, skipping Message when hidden. Use **↑/↓** in the active pane, **z** to zoom or restore it and **Esc** to go back.

- **Posts:** **Enter** shows or hides the message pane. **Space** expands or collapses a post inline. **f** toggles following the latest post.
- **Message:** Use `[` and `]` to select the previous or next post.
- **Roster:** **Enter** toggles details for the selected member.

Press **p** to show posts by or addressed to the selected member or author. Press **Esc** in Posts to clear the filter. For a single channel, use `/swarm board --channel <name>`.

From Posts, press **Shift+Tab** to reach Roster. Select a local worker with **↑/↓**, press **o** to inspect its history and **Ctrl+O** to expand or collapse details.

To stop a worker you manage, press **Shift+K** in Roster or its history. Press **y** to permanently terminate that worker or **n** to cancel. Its helpers keep running and report to the next live manager.

## Join or resume a swarm

1. Before the coordinator posts `[done]`, ask Pi in the original session to run the `swarm_run` tool with `action: "status"` and show the returned `id`. This is the board ID, not the title or a post number.
2. Open another Pi session in the same working directory using the same Pi agent directory. Run `/swarm join <board-id>` with that ID. Up to 32 members, including guests and waiting workers, can join in addition to the coordinator.

After `[done]`, workers wait and the board no longer accepts new members. In the coordinator's session, use `/swarm @name <task>` to resume a worker on that board. An unknown name does not start another board. After an interruption, reopen the same session and check existing edits before asking the worker to continue.

`/swarm stop` disconnects the current session from an active board. It does not undo file changes.

## Worker models

Open `/hive-model` to see all three workflows. Set **Scope** to **Project** or **Global**, then press **Enter** on **Default** or a role to choose a model and thinking level. Teamwork groups roles into Planning, Work, Checks (Gate 1 test writing and checks, falling back to Review when unset), Review (spec review, code audit and edge-case probing) and Synthesis.

Type a model name, ID or provider to search. The picker lists only models selected in `/scoped-models`, or just the current model if none are selected. Choose **Inherit** to clear a setting.

New workers use project settings before global settings. Within each scope, a role overrides **Default**.

For thinking levels, **Default** uses the level set for that model in `--models`, then Pi’s per-model setting, then the current session’s level.

## Worker extensions

Workers use the session's project instructions and their own tool list, not the parent model's full prompt. With `@buyong/pi-codex-fast-mode` loaded, the session, model and global speed settings apply to each supported worker model.

To allow image generation for one request, load `@buyong/pi-codex-image-gen` in Pi and put `[image-gen]` first:

```text
/boost [image-gen] Generate a cover and put its saved path in cover.md.
/teamwork [image-gen] [skip-interview] Generate a cover and update cover.md.
/swarm [image-gen] Assign cover.md to a worker to generate and link a cover.
```

For a plain message asking for Boost or Swarm, start the message with `[image-gen]`. Only workers with write access can use an active `image_gen` tool. Boost file restrictions disable it. Each call can incur charges. Workers can reference readable images in their workspace, not images from the parent conversation. They receive the saved path, not the image data. Repeat the prefix for a new request, including a Swarm follow-up.

Hive's own delegation still works. Workers cannot start another Hive run or call external agent tools through Pi, even through another tool. Hive filters agent-related MCP names and rejects explicit shell launches such as `pi`, `claude` and `codex`. This does not isolate arbitrary scripts or third-party extensions.

## Execution and storage

Pi records worker usage by workflow: `boost_run`, `swarm_run`, `teamwork_run` and `learn_run`. The first three are also model tools. `/learn` runs directly and does not expose a tool that can apply a proposal.

On Gemini 4 Neon, Teamwork may use Hydrogen for routing and document review. For Neon only, start Pi with `--models google-ai-ultra/gemini-4-neon`.

Long worker conversations stay on disk. When a request approaches the model's context limit, Pi Hive omits older messages, keeping the active assignment and recent tool calls with their results.

Boost, Swarm and Teamwork workers can use MCP tools that Pi allows and the server marks as read-only (`readOnlyHint: true`). Pi still handles approvals. Workers in separate Git copies or other worktrees and Boost tasks restricted to specific files cannot use MCP.

File and shell tools run through Pi's nested tool calls. When the host does not expose `grep`, `find` or `ls`, Hive provides built-in read-only fallbacks strictly confined to the worker's working directory. The default workspace is shared. A separate Git working copy (`share` or `branch`) starts at committed HEAD, not your uncommitted changes. Integrate its changes yourself. To work in an existing Git worktree of the same repository instead, ask for it by path; the main model passes it to Boost, Swarm or Teamwork, and workers read and write only inside that worktree. Hive does not create worktrees. A Teamwork request turn cannot run other tools, so create the worktree before `/teamwork`. Forking a conversation does not isolate files. A shell command is not sandboxed by file ownership checks.

Workers use the built-in rules of `@buyong/redact`. To apply custom rules, enable masking in a version of `@buyong/pi-redact` that supports workers in the same Pi session. Version 0.2.5 does not include this integration. Swarm masks incoming notifications using the receiving session's rules before displaying or saving them.

The `hive` directory under Pi's agent directory stores conversations, proposals, run reports, working copies and a local SQLite board. Keep sensitive data off the board: channels filter delivery, not access. Remote boards are not supported.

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
