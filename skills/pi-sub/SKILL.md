---
name: pi-sub
description: Use Pi's spawn_agent, send_message, stop_agent and followup_task tools or inspect a worker.
---

- `spawn_agent({task_name, message, model?, reasoning_effort?, cwd?})` starts a fresh agent. Include the assignment and any context it needs. No parent conversation is inherited. Pick a Pi model with `provider/id` and an optional thinking level. Use a distinct short name (letters, digits, dots, underscores or hyphens).
- The launch returns the name, HC terminal ID and saved session path if available. Final answers and failures arrive automatically. End your turn to wait. All four tools also work in codemode.
- `send_message({target, message})` steers a working child or sibling by name. A child can message `parent`. Messages are live, not queued for absent agents.
- `stop_agent({target})` stops one child by name. Use `stop_agent({all: true})` instead only to stop all your children.
- `followup_task({target, message})` reopens a finished child's own session by name. Unsaved sessions cannot be resumed.
- To inspect or interrupt one worker: `HC_SESSION=pi-subs hc read t2` or `HC_SESSION=pi-subs hc interrupt t2`, using its actual terminal ID. Do not force a message into a blocked dialog.
