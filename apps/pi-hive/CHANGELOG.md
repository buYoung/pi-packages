# Changelog

## [Unreleased]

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
