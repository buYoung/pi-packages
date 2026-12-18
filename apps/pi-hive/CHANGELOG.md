# Changelog

## [Unreleased]

### Improved

- Worker conversations use prompt caching. Before, every worker request turned caching off, so each of up to 80 turns sent its whole conversation uncached. Tool-free worker requests on Claude Bridge still use its separate summary path.

### Fixed

- Proposals and analyses from `answer` no longer join or change the conversation's provider state, for example a Devin run.
- On Claude Bridge, a worker's Claude Code session runs in the worker's working directory, such as its private clone, instead of the process's working directory. Workers announce their directory on the `claude-bridge:session-cwd` event.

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
