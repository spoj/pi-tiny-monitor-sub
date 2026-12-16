# pi-tiny-monitor-sub

A companion to [pi-tiny-monitor](https://github.com/spoj/pi-tiny-monitor) for parent-linked child Pi sessions and the workflows built from them.

`pi-sub` starts a child Pi session linked to the caller. Pass ordinary `pi` arguments except session selection options:

```bash
pi-sub -p "Check the edge case we just discussed."
pi-sub --fresh -p "Review src/ for correctness bugs. Report findings with file paths."
```

The extension marks the first prompt as the parent’s task. By default, it also quotes up to ten recent user texts (2,000 characters each) and gives the child a path to a text snapshot of the active conversation at launch. Pi’s branch, compaction and context edits apply. The snapshot sits beside the child as `<child-session>.context.txt`. It includes tool calls and results, not system prompts, thinking or image data.

The quoted text goes to the child’s model, even across providers. Use `--fresh` to omit both the quotes and the snapshot. This changes the prompt, not filesystem permissions. A missing or unsaved parent, `--no-session` or a missing transcript also means task only. Prompt wrapping needs this extension loaded in the child.

Under `monitor`, the child prints its session path on stderr and returns its answer on stdout. After it finishes or you stop it, continue that exact child with `pi --session PATH -p "Follow up on X"`. `pi -c` could select a sibling.

`pi-sub` writes the child's session header beside the parent session, then runs Pi with `--session FILE`. It creates the session directory if Pi has not yet done so. An unsaved parent or an explicit `pi-sub --no-session` starts an in-memory child instead, with no session file or link. Outside a Pi session it looks for a directly executable `pi` on `PATH`. On Windows with only a `pi.cmd` shim, run `pi-sub` from within Pi so it can reuse the parent command without routing prompts through a shell.

At session start the extension puts `bin/` on Pi's `PATH`, exports the session file as `PI_SESSION_FILE` as Pi's bash tool does for its own commands, and exports the command that launched Pi as `PI_SUB_COMMAND`. The child runs that same Pi directly; on Windows `pi` is a `.cmd` shim that Node cannot spawn without a shell. Commands started by `monitor` inherit these settings. Pi also passes its `--agent-dir` profile to children via `PI_CODING_AGENT_DIR`. Session shutdown restores the previous values.

## Workflows

The bundled `workflow` skill follows Claude Code's dynamic workflows: work too big for one context runs as a script that orchestrates child agents. The model writes one only on request, when the user says "ultracode" or asks for a workflow in their own words; "ultracode on" makes that standing for every substantive task until "ultracode off". The script is an ES module that fans the work out and has other agents try to refute the results, and the model runs it through `monitor`:

```js
import { agent } from "file:///…/pi-tiny-monitor-sub/skills/workflow/wf.mjs";

const files = await agent("List the TypeScript modules under src/.", { json: true });
const reviews = await Promise.allSettled(files.map((file) => agent(`Review ${file} for correctness bugs.`)));
```

`agent(task, { model, tools, json })` runs `pi-sub --fresh -p`. Include shared context explicitly in the task. There are at most `WF_CONCURRENCY` (default 16) children at once and `WF_MAX_AGENTS` (default 100) calls per run. Both limits must be positive integers. Each answer is saved in `out/` beside the script, even with `--no-session`. Rerunning the script reuses unchanged calls within the same working directory and Pi profile, so a stopped or edited workflow resumes instead of starting over.

## Install

```bash
pi install git:github.com/spoj/pi-tiny-monitor
pi install git:github.com/spoj/pi-tiny-monitor-sub
```

Or try it locally:

```bash
pi -e ../pi-tiny-monitor -e .
```

## Development

```bash
npm ci
npm run check
```
