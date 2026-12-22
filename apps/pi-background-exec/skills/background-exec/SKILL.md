---
name: background-exec
description: Run long shell commands such as builds, tests, and simulations with the background_exec tool, and handle the background-job-finished and background-jobs-finished messages that report their results. Use before starting such a command and whenever one of those messages arrives.
---

# Background shell jobs

- Use `background_exec` for long commands such as builds, tests, and simulations (TUI or RPC sessions only). `command` runs in the session's working directory; use `cd PATH && COMMAND` to run elsewhere. `timeout` is optional, in seconds; without it the job has no limit.
- Run the command in the foreground: no `nohup` or trailing `&`. Keep the returned `jobId`, then end the turn or do independent work. The completion message wakes you, so do not `sleep` or poll to wait for it.
- On `background-job-finished` or `background-jobs-finished` (with `results[]`), check each `status`, `exitCode`, and `logTail` (up to 1 KiB or 12 lines). Read `logPath` only when the excerpt is not enough. `remainingJobs` counts the jobs still running.
- `background_job`: pass `jobId` with `action: "status"` or `"cancel"`. Cancel a job you started by mistake or no longer need. To check on a job, use `status` instead of starting it again.
- Switching, reloading, or quitting the session cancels its jobs; ending a turn does not. Each job's record stays at `resultPath`; nothing recovers a cancelled job.
