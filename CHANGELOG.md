# Changelog

## [0.5.1]

- Treat a `not_found` response from `hc kill` during `stop_agent` as an already-finished worker instead of failing the stop and delivering a stale completion.
- Frame live messages to the parent as single-line JSON across the inbox relay so multiline messages arrive intact in one update.

## [0.5.0]

- **Breaking:** `spawn_agent` and `followup_task` no longer return a shared monitor ID. Use `stop_agent({ target: "review" })` to stop one child or `stop_agent({ all: true })` for the team. Saved follow-ups still work.
- Subagents now need only Pi, Node and HC. The live inbox closes after the last task. Losing its reader no longer cancels work or prevents final answers. A gap in the separate HC terminal lifecycle stream now fails the group instead of waiting indefinitely.
- New workflow cache directories and answer files are private to the user on Unix.

## [0.4.1]

- Keep HC attach and detach notices out of agent messages and workflow output. Stopping an inbox after a conversation no longer wakes the parent with a spurious message. Multiline messages still pass through.

## [0.4.0]

- Replace the `pi-sub` launcher with `spawn_agent`, `send_message` and `followup_task`. Requires `pi-tiny-monitor` 0.3.0 or newer and Herdr Core (`hc`).
- Start interactive Pi workers in a separate HC session. They exit after reporting and reopen their own saved session for follow-ups.
- Start each child with only its assignment. No inherited conversation, automatic quotes, snapshots or context forks.
- Use the same runtime for opted-in workflows. Keep concurrency limits and resume, leave strategy to the agent.

## [0.3.1]

- Quote Pi user text directly, without interpreting any application-specific formats.

## [0.3.0]

- Give `pi-sub` the last ten user messages and a path to a frozen transcript. Use `--fresh` to send only the task, as workflows do. Earlier workflow answers are not reused.
- Mark the first prompt as a subagent assignment. Under `monitor`, print the saved child session path for follow-ups.

## [0.2.2]

- Remove unused session headers when Pi fails to launch. Give concurrent workflow runs separate staging files.

## [0.2.1]

- Keep one helper directory on PATH in nested sessions.
- Scope workflow answers to the working directory as well as the Pi profile. Older cached answers will not be reused.
- Report child startup failures instead of broken pipes when sending long prompts.

## [0.2.0]

- Keep children of unsaved sessions in memory and support explicit `pi-sub --no-session`.
- Start children before Pi has created the session directory.
- Separate workflow caches by Pi profile and fail fast on invalid concurrency or call limits.
