# pi-tiny-monitor-sub

Give a fresh Pi agent a task, exchange messages while it works, then follow up in its own session. Each agent runs in an interactive [Herdr Core](https://github.com/herdrdev/herdr-core) terminal. The parent can be a normal Pi TUI or RPC session, inside or outside HC.

## Install

Use Pi 1.10 or newer, Node.js, `hc` on PATH and [pi-tiny-monitor](https://github.com/spoj/pi-tiny-monitor) 0.3.0 or newer.

```sh
pi install git:github.com/spoj/pi-tiny-monitor
pi install git:github.com/spoj/pi-tiny-monitor-sub
```

Start a new Pi session or use `/reload`. The background tools are not available in print or JSON mode. Version 0.4 replaces the old `pi-sub` executable. No LMK, manual server start or special parent terminal is needed.

## Tools

All three are direct Pi tools and callable from codemode. For example:

```js
const child = await tools.spawn_agent({
  task_name: "review",
  message: "Review parser.ts for incorrect handling of empty fields. Report findings only."
});
return child; // task_name, terminal, shared monitor, and session path if saved
```

- **spawn_agent** takes a unique `task_name` (1–64 letters, digits, dots, underscores or hyphens), `message`, and optional `model` (Pi's `provider/id`), `reasoning_effort` (Pi thinking level), and `cwd` (relative to the parent). Defaults to the configured Pi model and parent's working directory. At most 16 active children per parent.
- **send_message** takes `target` and `message`. Target a working child or sibling by name, or `parent` from a worker. This is live steering, not a durable queue. Messages to the parent can wake it. Use short plain text (8 KiB max); HC refuses blocked or unready workers. Never force a message into a dialog.
- **followup_task** takes `target` and `message`. Reopens the named child's saved Pi session with the same working directory and model selection. Wait for completion before following up. References are stored on the parent's active branch and survive a parent restart.

Each launch returns immediately. The final text or an error arrives automatically. End the turn to wait. The child exits once Pi settles, including retries and queued work; the terminal is removed. A saved child gets a new session header with a `parentSession` link, **not** the parent's conversation. No quotes, snapshots or context forks. An unsaved parent gets in-memory children without follow-ups.

## Inspect and stop

The first launch starts one shared inbox under `HC_SESSION=pi-subs`. The monitor observes that inbox. HC owns the worker terminals and reports exits through its event stream. Use the returned terminal ID:

```sh
HC_SESSION=pi-subs hc ls
HC_SESSION=pi-subs hc read t2
HC_SESSION=pi-subs hc attach t2
HC_SESSION=pi-subs hc interrupt t2
```

In PowerShell set `$env:HC_SESSION = 'pi-subs'` in a separate shell. If you use a custom HC socket, clear `HC_SOCKET` first. To stop the entire team, use `monitor_stop` with the shared monitor ID. Closing or reloading the parent ends its team too. The inbox checks the owner's PID in case of a crash. A new delegation creates a new inbox if needed.

The separate HC session keeps the normal terminal list clean; it is **not a sandbox**. Workers run as your user, have access to your files and global Pi profile, and read local agent instructions. They use HC's login environment, not arbitrary exports from the parent shell. They start with `--no-approve` to avoid loading project-local extensions or prompting for trust unattended. The launcher uses private temporary files for a single task and its result, keeping long prompts out of argv and final answers out of terminal scraping. Normal Pi history, HC state and monitor logs can contain private data.

## Workflows

The [workflow skill](skills/workflow/SKILL.md) is opt-in. Node scripts under `monitor` call `agent(task, { model, tools, json })` from [wf.mjs](skills/workflow/wf.mjs). They use the same interactive HC workers. By default at most 16 run together and 100 calls are allowed per script (`WF_CONCURRENCY`, `WF_MAX_AGENTS`). Successful answers are cached in `out/` beside the script, even if Pi sessions are unsaved.

## Development

```sh
npm ci
npm run check
npm run smoke
```

The smoke test needs `hc` and an adjacent `../pi-tiny-monitor` checkout. It runs real Pi and HC processes against a loopback test model, using disposable sessions, a scratch profile and isolated HC paths. Set `PI_SMOKE_SCALE=32` for a larger workflow test.
