---
name: workflow
description: Write and run a workflow, a script that coordinates multiple Pi agents. Use only when the user says "ultracode" or explicitly asks for a workflow or multi-agent orchestration.
---

## When to run one

A workflow is a script that coordinates child agents and decides what to report. Run one only after explicit opt-in: the user says "ultracode" or asks for a workflow or multi-agent orchestration in their own words. If a workflow would help but the user hasn't opted in, explain what you'd run and roughly what it would cost, then ask.

"ultracode TASK" opts that task in. "ultracode on" opts every substantive task in until "ultracode off". Conversational turns and trivial mechanical edits do not need a workflow. Choose the structure that fits the task.

## Run it

Write an ES module in a fresh directory (e.g. `mktemp -d /tmp/workflow-XXXX`). Run it with Node under `monitor` from the working directory the agents should use. Workflows use the same Herdr Core (`hc`) runtime as the native agent tools. Progress, blocked notices and explicit child messages appear in the monitor output. Print the result last and write bulky output to files.

Import `agent` from the `file://` URL of `wf.mjs` in this skill's directory. `agent(task, { model, tools, json })` resolves to the final answer, or with `json: true` to the final JSON block. It rejects if the agent fails or the JSON does not parse. `model` takes `provider/id[:thinking]` and defaults to Pi's default model. `tools` takes a Pi `--tools` list. Use the task's first line as a short progress label. Agents can read local instructions but don't inherit the parent conversation, so include the context they need in the task. When a saved Pi parent is available, its session is linked.

`WF_CONCURRENCY` (default 16) caps concurrent workers. `WF_MAX_AGENTS` (default 100) caps calls per run, including cache hits. Both must be positive integers.

## Resume

Successful answers are saved in `out/` beside the script even without a saved session. Rerun the script from the same working directory under the same Pi profile to reuse unchanged calls, even from a different parent session. Only new, changed and failed calls run again. Keep prompts stable if you want cache hits; changed files do not invalidate saved answers, so use a fresh workflow directory if agents need to inspect them again.
