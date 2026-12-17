---
name: pi-sub
description: How to start a child Pi agent, pass context, choose a model, collect its result and resume its session.
---

`pi-sub -p "TASK"` starts a child and marks its first prompt as your assignment. State the task and expected result.

- To run in the background, call `monitor` directly, not inside `codemode`. The child's final answer arrives as monitor output when it exits.
- By default the child gets up to ten recent user texts and a path to a snapshot of this conversation. `--fresh` omits both, so supply a self-contained task.
- Pick the child's model with `--model provider/id[:thinking]`.
- Bound long runs with `timeout`, for example `timeout 2h pi-sub -p "TASK"`.
- Monitor output includes the saved child’s session path. Once it exits, follow up with `pi --session PATH -p "TASK"`, not `-c`. An unsaved parent or `--no-session` means task only, no saved child.
