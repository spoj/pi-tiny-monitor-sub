# pi-tiny-monitor-sub

Give a fresh Pi agent a task, exchange messages while it works, then follow up in its own session. Each agent runs in an interactive [Herdr Core](https://github.com/herdrdev/herdr-core) terminal. The parent can be a normal Pi TUI or RPC session, inside or outside HC.

## Install

Use Pi 1.10 or newer, Node.js 22.19+ and `hc` on PATH. No other Pi extension is required.

```sh
pi install git:github.com/spoj/pi-tiny-monitor-sub
```

Start a new Pi session or use `/reload`. The background tools are not available in print or JSON mode.

## Tools

Use the tools directly or from codemode. For example:

```js
const child = await tools.spawn_agent({
  task_name: "review",
  message: "Review parser.ts for incorrect handling of empty fields. Report findings only."
});
return child; // task_name, terminal, and session path if saved
```

- **spawn_agent** takes a unique `task_name` (1–64 letters, digits, dots, underscores or hyphens), `message`, and optional `model` (Pi's `provider/id`), `reasoning_effort` (Pi thinking level), and `cwd` (relative to the parent). Defaults to the configured Pi model and parent's working directory. At most 16 active children per parent.
- **send_message** takes `target` and `message`. Target a working child or sibling by name, or `parent` from a worker. This is live steering, not a durable queue. Messages to the parent can wake it, but a last message can race with shutdown; include important findings in the final answer. Use short plain text (8 KiB max); HC refuses blocked or unready workers. Never force a message into a dialog.
- **stop_agent** takes a running child’s `target` name. `stop_agent({ target: "review" })` ends only that task. To stop all your children, pass `{ all: true }` instead. An explicit stop replies in the tool result and does not send another wake-up.
- **followup_task** takes `target` and `message`. Reopens the named child's saved Pi session with the same working directory and model selection. Wait for completion before following up. References are stored on the parent's active branch and survive a parent restart.

Each launch returns immediately. The final text or an error arrives automatically. End the turn to wait. The child exits once Pi settles, including retries and queued work; the terminal is removed. A saved child gets a new session header with a `parentSession` link, **not** the parent's conversation. No quotes, snapshots or context forks. An unsaved parent gets in-memory children without follow-ups.

## Inspect and stop

Use task names to steer, stop and resume. To see the actual Pi terminal, use the returned terminal ID:

```sh
HC_SESSION=pi-subs hc ls
HC_SESSION=pi-subs hc read t2
HC_SESSION=pi-subs hc attach t2
HC_SESSION=pi-subs hc interrupt t2
```

In PowerShell set `$env:HC_SESSION = 'pi-subs'` in a separate shell. If you use a custom HC socket, clear `HC_SOCKET` first. Closing or reloading the parent ends its team. Active workers share a temporary HC parent that checks the caller’s PID in case of a crash. It goes away when the last task finishes. Live messages and final answers travel separately: if the live reader exits, you get a warning, and workers can still finish. If HC stops reporting terminal exits reliably, the group ends with an error rather than waiting indefinitely.

The separate HC session keeps the normal terminal list clean; it is **not a sandbox**. Workers run as your user, have access to your files and global Pi profile, and read local agent instructions. They use HC's login environment, not arbitrary exports from the parent shell. They start with `--no-approve` to avoid loading project-local extensions or prompting for trust unattended. The launcher uses private temporary files for a single task and its result, keeping long prompts out of argv and final answers out of terminal scraping. Normal Pi history and HC state can contain private data.

## Workflows

The [workflow skill](skills/workflow/SKILL.md) is opt-in. Node scripts (optionally run under [monitor](https://github.com/spoj/pi-tiny-monitor) for background delivery) call `agent(task, { model, tools, json })` from [wf.mjs](skills/workflow/wf.mjs). They use the same interactive HC workers. By default at most 16 run together and 100 calls are allowed per script (`WF_CONCURRENCY`, `WF_MAX_AGENTS`). Successful answers are cached in `out/` beside the script, even if Pi sessions are unsaved.

## Development

```sh
npm ci
npm run check
npm run smoke
```

The smoke test needs `hc`, not a monitor installation. It runs real Pi and HC processes against a loopback test model, using disposable sessions, a scratch profile and isolated HC paths. Set `PI_SMOKE_SCALE=32` for a larger workflow test.
