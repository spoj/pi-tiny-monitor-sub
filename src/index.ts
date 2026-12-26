import { resolve } from "node:path";
import { Type } from "typebox";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Team, type Agent } from "./runtime.mjs";
import { worker } from "./worker.ts";

const record = "pi-tiny-monitor-sub:agent";
const maxActive = 16;
const task = Type.String({ pattern: "^[a-zA-Z0-9_.-]{1,64}$", description: "Task name (letters, digits, ._-)" });
const message = Type.String({ minLength: 1 });
const started = Type.Object({
	task_name: Type.String(), terminal: Type.String(), session: Type.Optional(Type.String()),
});

function piCommand() {
	// A compiled Bun entry is part of the executable, not a script argument.
	const script = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(process.argv[1]) ? [] : [process.argv[1]];
	return [process.execPath, ...process.execArgv, ...script];
}

export default function piTinyMonitorSub(pi: ExtensionAPI): void {
	const team = new Team(notify);
	const assignment = worker(pi, () => team.size > 0);
	let stopped = false;
	let pending: Array<{ type: "text"; text: string }> | undefined;

	// Coalesce concurrent completions until Pi consumes this steering message.
	function notify(text: string) {
		if (stopped) return;
		const item = { type: "text" as const, text };
		if (pending) {
			pending.push(item);
			return;
		}
		pending = [item];
		pi.sendMessage({ customType: "pi-sub", content: pending, display: true }, { deliverAs: "steer", triggerTurn: true });
	}

	pi.on("message_start", ({ message }) => {
		if (message.role === "custom" && message.customType === "pi-sub" && message.content === pending) pending = undefined;
	});
	pi.on("agent_settled", (_event, ctx) => { if (ctx.isIdle()) pending = undefined; });

	// Persist references on the active branch, not tasks, answers, or a map of
	// live terminals. This also works when spawned through codemode.
	function lookup(ctx: ExtensionContext, name: string) {
		for (const entry of ctx.sessionManager.getBranch().toReversed()) {
			if (entry.type === "custom" && entry.customType === record) {
				const agent = entry.data as Agent;
				if (agent.task === name) return agent;
			}
		}
	}

	async function launch(ctx: ExtensionContext, agent: Agent, message: string, signal?: AbortSignal) {
		if (stopped) throw new Error("Session has shut down.");
		const { task } = agent;
		if (task === "parent" || task === assignment()?.task) throw new Error("Choose a distinct task_name.");
		if (team.size >= maxActive) throw new Error(`${maxActive} active agents; wait for a result before starting more.`);
		const run = await team.run({
			...agent, message, signal, command: piCommand(), profile: getAgentDir(), parent: ctx.sessionManager.getSessionFile(),
		});
		const data: Record<string, string> = { task_name: task, terminal: run.terminal };
		if (run.session) data.session = run.session;
		void run.result.then(outcome => {
			if (!outcome) return; // An explicit stop already replied to its caller.
			if (outcome.error !== undefined) notify(`[Agent ${task} failed] ${outcome.error}`);
			else notify(`[Agent ${task} completed]\n${outcome.answer}`);
		});
		if (!agent.session && run.session) pi.appendEntry(record, { ...agent, cwd: run.cwd, session: run.session });
		return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data, details: data };
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "print" || ctx.mode === "json") return;
		// Pi's shell tools supply the session file. Workflows also need the actual
		// executable (not necessarily the "pi" on PATH).
		const previous = process.env.PI_SUB_COMMAND;
		process.env.PI_SUB_COMMAND = JSON.stringify(piCommand());
		pi.on("session_shutdown", () => {
			stopped = true;
			if (previous === undefined) delete process.env.PI_SUB_COMMAND;
			else process.env.PI_SUB_COMMAND = previous;
			return team.stop();
		});

		pi.registerTool({
			name: "spawn_agent", label: "Spawn agent",
			description: "Start a fresh Pi subagent. Give a self-contained task: it sees no parent history. Results arrive automatically. End your turn to wait. The returned HC terminal is in HC_SESSION=pi-subs.",
			promptSnippet: "Delegate a self-contained task to a fresh background Pi agent",
			parameters: Type.Object({
				task_name: task, message,
				model: Type.Optional(Type.String({ description: "Pi model, e.g. provider/id. Defaults to Pi's configured model." })),
				reasoning_effort: Type.Optional(Type.String({ description: "Pi thinking level for this agent" })),
				cwd: Type.Optional(Type.String({ description: "Working directory (default: yours)" })),
			}),
			outputSchema: started,
			async execute(_id, args, signal, _update, ctx) {
				if (lookup(ctx, args.task_name)) throw new Error("That task_name exists. Use followup_task or a new name.");
				return launch(ctx, {
					task: args.task_name, cwd: resolve(ctx.cwd, args.cwd ?? "."), model: args.model, reasoning: args.reasoning_effort,
				}, args.message, signal);
			},
		});
		pi.registerTool({
			name: "send_message", label: "Message agent",
			description: "Send a short message to a running child or sibling by task name, or to 'parent'. Steers active workers; does not reopen a finished task.",
			parameters: Type.Object({ target: task, message }),
			async execute(_id, { target, message }) {
				await team.send(target, message, assignment());
				return { content: [{ type: "text", text: `Sent to ${target}.` }], details: undefined };
			},
		});
		pi.registerTool({
			name: "stop_agent", label: "Stop agent",
			description: "Stop one running child by task name, or explicitly pass all:true instead to stop all your children.",
			parameters: Type.Object({ target: Type.Optional(task), all: Type.Optional(Type.Boolean()) }),
			async execute(_id, { target, all }) {
				if (target && !all) await team.stop(target);
				else if (target === undefined && all === true) await team.stop();
				else throw new Error("Provide a target or all:true, not both.");
				return { content: [{ type: "text", text: `Stopped ${target ?? "all agents"}.` }], details: undefined };
			},
		});
		pi.registerTool({
			name: "followup_task", label: "Follow up",
			description: "Resume a finished child by task name with a new assignment. Retains only that child's own history. Not available for unsaved sessions.",
			parameters: Type.Object({ target: task, message }), outputSchema: started,
			async execute(_id, { target, message }, signal, _update, ctx) {
				const agent = lookup(ctx, target);
				if (!agent?.session) throw new Error(`No saved child named ${target} on this branch.`);
				return launch(ctx, agent, message, signal);
			},
		});
	});
}
