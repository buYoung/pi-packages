# Changelog

## [Unreleased]

## [0.6.2] - 2026-12-28

### Fixed

- `/boost`, `/swarm` and `/teamwork` no longer stop with a `prompt-capture` error on Claude Bridge models when `ask_user_question` is active.
- Hive no longer mistakes `image_gen` for a question tool. The main model and workers with write access can use it during Hive tasks.

## [0.6.1] - 2026-12-28

### Improved

- `/learn` runs in the conversation instead of a selection dialog that printed the whole file. Pi shows a short summary and saves the full proposal to a file. Reply to revise or approve it.

## [0.6.0] - 2026-12-26

### New

- Workers can use installed Pi and MCP tools within their file and role permissions. Searching for tools does not change the parent session’s tool list.
- Workers inherit Fast Mode settings. When `image_gen` is active, workers with write access can generate images without a prefix. Image calls may incur charges.

### Improved

- Hive blocks known user-question tools and external agent launches, including nested Pi calls. The initial Teamwork interview and Pi approvals still work.

### Fixed

- Workers keep separate task lists with `@capdiem/pi-todo` and `@juicesharp/rpiv-todo`.
- Hive checks every file in a multi-file edit before applying it.

## [0.5.0] - 2026-12-22

### New

- Boost can run 2–8 parallel sub-workers per wave through `dispatch_workers` on multi-file or multi-area tasks. Coding sub-workers own disjoint files and run only the permitted `checks` commands. Investigation sub-workers are read-only.
- On multi-file coding runs, Boost's `ImprovementWorker` first dispatches parallel read-only adversarial critics, then fixes the defects they find.
- Teamwork coding tasks run implementation as multi-wave parallel work on disjoint files. Verification has two gates: Gate 1 runs the canonical build and tests, and Gate 2 does an independent code review with edge-case probing.
- Teamwork has a non-coding research mode (`"mode": "research"`) for investigation, architecture review and audit tasks. It skips file edits and Gate 1 checks, runs parallel read-only researchers, then does independent Gate 2 verification and synthesis.
- `/hive-model` has a Checks slot for Teamwork Gate 1 test writing and checks. It uses the Review setting when unset.
- In Pi's fullscreen TUI, a live worker widget above the editor and the Boost/Teamwork tool card show worker status while a run is active. Click a worker row or the run header, or press Alt+W, to open a live worker viewer without interrupting the run.
- Completed Boost and Teamwork runs can be reopened from the transcript, including after `/resume`. In the viewer, `<` and `>` switch between runs in the session, `[` and `]` switch workers while zoomed, Ctrl+O expands or collapses all steps, and f toggles live following.
- While a Swarm is active in the fullscreen TUI, a clickable live Swarm widget appears above the editor. Click its header to open the board, or click a worker row to open that worker's live history.
- The Swarm board supports mouse clicks and wheel scrolling in fullscreen mode. Press v for an Overview mode that shows progress, totals, member states, isolated workspaces and recent milestone posts.
- On isolated `share` and `branch` copies, a Swarm coordinator can allow shell checks with `allowChecks: true`, optionally limited to an exact `checks` list. This is not allowed when the request forbids shell use.
- `swarm_run` with `action: "diff"` shows an isolated copy's git status, commits and diff without changing anything. Use it before landing changes, killing the worker or posting `[done]`.
- A Swarm stall watchdog wakes workers that missed a mention or were orphaned, and alerts `@coordinator` when an open board sits idle.
- When the host has no `grep`, `find` or `ls` tool, workers get built-in read-only versions limited to their working directory.

### Improved

- Boost sub-workers' shell checks and Teamwork read-only shell inspection are less likely to block a run. Failed read-only shell probes in Teamwork no longer count as blocking failures. Gate 2 auditors are told to use file tools for inspection and repeatable bash checks.
- Boost verification now rejects a read whose output is cut off at 24 KB. The error tells the verifier to retry with `offset` and a smaller `limit`, and the verifier instructions now say to use `limit` of 300 or less for large files.

### Fixed

- Teamwork research mode no longer fails on symlinked paths such as a symlinked `node_modules` when it hashes inspected files.
- Exploratory shell commands that failed but were later recovered no longer block Gate 2 auditors once checks pass.
- Boost no longer treats a file as unread after a parallel sibling worker updates it. Re-reading the file now counts as fresh evidence.

## [0.4.1] - 2026-12-21

### Fixed

- Proposals and analyses from `answer` no longer join or change the conversation's provider state, for example a Devin run.
- On Claude Bridge, a worker's Claude Code session runs in the worker's working directory, such as its private clone, instead of the process's working directory. Workers announce their directory on the `claude-bridge:session-cwd` event.

## [0.4.0] - 2026-12-20

### New

- In Pi's interactive UI, the main model can start Boost or Swarm when your latest message names it, such as “use swarm to …”.
- Boost, Swarm and Teamwork workers can work in an existing Git worktree of the same repository.

### Improved

- One coordinator wake covers every board post that arrived since the previous wake, so a report split into several posts wakes the coordinator once. Untruncated notices advance the read cursor without asking for `read_board`; truncated notices list the batched post numbers and keep them unread.
- Workers use fewer tokens. They make independent tool calls in one response, and Swarm workers can park without first reading the board. A woken Swarm worker receives only posts that mention it or reach its channels, sends no second report after posting `[done]` or `[blocked]` (including multi-mention and tagged reports), and receives a wrap-up warning five turns before the tool-turn limit. The coordinator gives new tasks to new workers and mentions a worker only when it must act. Terminating, switching the model of, or completing the board for a waiting worker also ends its Claude Bridge query.

### Fixed

- Workers on providers other than Claude Bridge, such as OpenAI Codex, reuse their prompt cache across calls.
- Failed Swarm workers (such as after rate limits) no longer wake each other in loops on `[blocked]` posts or broadcasts; they wait for a direct recovery mention from their manager or a model switch, and finishing with a text report resets `mentions_only` to true.
- Failed worker turns no longer append repeated user prompts or model changes to the worker session file on disk, and context trimming accounts for non-ASCII token density and prior measured prompt usage before requests overflow the context window.
- Workers given a worktree path that is a symlink to the session's own checkout keep their read-only MCP tools instead of losing them.

## [0.3.0] - 2026-12-14

### New

- Boost, Swarm and Teamwork workers can use read-only MCP tools.

## [0.2.1] - 2026-12-14

### Improved

- `/hive-model` explains each role and shows the default thinking level for the selected model.

### Fixed

- Workers now respect per-model thinking levels from `--models` and Pi settings.
- Claude Bridge workers can use their tools, and coordinators can call `swarm_wait` on the first turn.
- Boost and Teamwork withhold the shell tool for explicit “no shell” requests.
- Boost now distinguishes the initial worker’s edits from the next worker’s review.
- Teamwork checks document reviews against completed stages and accepts notes after a fenced JSON segment list.
- With `@buyong/pi-background-exec`, Herdr no longer signals completion while Swarm waits for replies.

## [0.2.0] - 2026-12-13

### New

- `/hive-model`: Search selected models and set thinking levels by role for Boost, Swarm and Teamwork.

## [0.1.1] - 2026-12-13

### New

- `/boost`: Separate workers refine and independently verify delegated coding and research.
- `/swarm`: Coordinate workers on a local board that saves their posts. Workers edit only assigned files and can resume on follow-up requests.
- `/learn`: Review proposed changes before updating project rules or skills.
- `/teamwork`: Review a brief before assigning work to specialists, or skip the interview to use your original request. Teamwork checks the results independently before marking work complete.
