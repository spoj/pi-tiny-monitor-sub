---
name: pi-sub
description: Delegate work to a child Pi agent. Use when work can proceed in parallel or would flood this context.
---

`pi-sub -p "TASK"` starts a child and marks its first prompt as your assignment. Give it a specific job and expected result.

- For background work call `monitor` directly, not inside `codemode`; the child's final answer arrives as monitor output when it exits. Use `codemode` for short tool batches that don't need a separate agent.
- By default the child gets up to ten recent user texts and a path to a snapshot of this conversation. Use `--fresh` for blind reviews or when the child’s model should not get that context. Supply a self-contained task then.
- Pick the child's model with `--model provider/id[:thinking]`.
- Bound long runs with `timeout`, for example `timeout 2h pi-sub -p "TASK"`.
- Monitor output includes the saved child’s session path. Once it exits, follow up with `pi --session PATH -p "TASK"`, not `-c`. An unsaved parent or `--no-session` means task only, no saved child.
