import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { send, Team, type Agent, type Observer } from "./runtime.mjs";
import { worker } from "./worker.ts";

const record = "pi-tiny-monitor-sub:agent";
const maxActive = 16;
const task = Type.String({ pattern: "^[a-zA-Z0-9_.-]{1,64}$", description: "Task name (letters, digits, ._-)" });
const message = Type.String({ minLength: 1 });
const started = Type.Object({
	task_name: Type.String(), terminal: Type.String(), monitor: Type.String(), session: Type.Optional(Type.String()),
});

function piCommand() {
	// A compiled Bun entry is part of the executable, not a script argument.
	const script = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(process.argv[1]) ? [] : [process.argv[1]];
	return [process.execPath, ...process.execArgv, ...script];
}

function observe(pi: ExtensionAPI, cwd: string, argv: string[], env: NodeJS.ProcessEnv, notify: (s: string) => void, shutdown: () => void) {
	// The observer starts with an ANSI screen dump. Consume complete message
	// lines directly: a burst must not permanently silence a long-lived inbox.
	const decoder = new StringDecoder();
	let pending = "";
	let seenMessage = false;
	let handle: Observer | undefined;
	let failure: Error | undefined;
	pi.events.emit("pi-tiny-monitor:run", {
		argv, cwd, env, command: `Pi agent inbox · HC_SESSION=${env.HC_SESSION} · ${argv.at(-1)}`,
		onData(data: Buffer) {
			const lines = (pending + decoder.write(data)).split("\n");
			pending = lines.pop()!.slice(-64 * 1024);
			for (const line of lines) {
				let text = stripVTControlCharacters(line).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
				if (!seenMessage) {
					const start = text.indexOf("[Message from ");
					if (start < 0) continue;
					seenMessage = true;
					text = text.slice(start);
				}
				if (text.trim()) notify(text.slice(0, 16384));
			}
		},
		onStart(run: Observer) {
			handle = run;
			void run.done.then((exit) => { if (exit.sessionShutdown) shutdown(); });
		},
		onError: (error: Error) => { failure = error; },
	});
	if (!handle) throw failure ?? new Error("Enable pi-tiny-monitor >=0.3.0 in this Pi session to spawn agents.");
	return handle;
}

export default function piTinyMonitorSub(pi: ExtensionAPI): void {
	let team: Team | undefined;
	let opening: Promise<Team> | undefined;
	let restore: (() => void) | undefined;
	let stopped = false;
	const active = new Set<string>();
	const assignment = worker(pi, () => active.size > 0);

	function notify(content: string) {
		if (stopped) return;
		const queued = pending !== undefined;
		pending ??= [];
		pending.push({ type: "text", text: content });
		if (!queued) pi.sendMessage({ customType: "pi-sub", content: pending, display: true }, { deliverAs: "steer", triggerTurn: true });
	}

	// Coalesce concurrent completions until Pi consumes this steering message.
	let pending: Array<{ type: "text"; text: string }> | undefined;
	pi.on("message_start", ({ message }) => {
		if (message.role === "custom" && message.customType === "pi-sub" && message.content === pending) pending = undefined;
	});
	pi.on("agent_settled", (_event, ctx) => { if (ctx.isIdle()) pending = undefined; });

	function inbox(cwd: string) {
		if (!team || team.closed) {
			team = new Team();
			opening = team.open(
				(argv, env) => observe(pi, cwd, argv, env, notify, () => { stopped = true; }),
				(task, terminal, reason) => notify(`[Agent ${task} blocked in ${terminal}] ${reason ?? "Input required"}`),
			);
		}
		return opening!;
	}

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
		const { task } = agent;
		if (task === "parent" || task === assignment()?.task) throw new Error("Choose a distinct task_name.");
		if (active.has(task)) throw new Error(`${task} is running. Use send_message to steer it.`);
		if (active.size >= maxActive) throw new Error(`${maxActive} active agents; wait for a result before starting more.`);
		signal?.throwIfAborted();
		active.add(task);
		try {
			const group = await inbox(ctx.cwd);
			const run = await group.run({
				...agent, message, signal, command: piCommand(), profile: getAgentDir(), parent: ctx.sessionManager.getSessionFile(),
			});
			const data: Record<string, string> = { task_name: task, terminal: run.terminal, monitor: group.observer!.id };
			if (run.session) data.session = run.session;
			void run.result.then((outcome) => {
				active.delete(task);
				if (outcome.error !== undefined) notify(`[Agent ${task} failed] ${outcome.error}`);
				else notify(`[Agent ${task} completed]\n${outcome.answer}`);
			});
			if (!agent.session && run.session) pi.appendEntry(record, { ...agent, cwd: run.cwd, session: run.session });
			return {
				content: [{ type: "text" as const, text: JSON.stringify(data) }],
				structuredContent: data, details: data,
			};
		} catch (error) {
			active.delete(task);
			throw error;
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "print" || ctx.mode === "json") return;
		// Workflows launched by monitor use the same Pi executable and profile.
		const previous = ["PI_SESSION_FILE", "PI_SUB_COMMAND"].map(key => [key, process.env[key]] as const);
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) process.env.PI_SESSION_FILE = sessionFile;
		else delete process.env.PI_SESSION_FILE;
		process.env.PI_SUB_COMMAND = JSON.stringify(piCommand());
		restore = () => {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};

		pi.registerTool({
			name: "spawn_agent", label: "Spawn agent",
			description: "Start a fresh Pi subagent. Give a self-contained task: it sees no parent history. Results arrive automatically. End your turn to wait. The returned HC terminal is in HC_SESSION=pi-subs; the inbox monitor is shared by all your workers.",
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
				const self = assignment();
				if (active.has(target)) await send(team?.name, "parent", target, message);
				else if (self) await send(self.team, self.task, target, message);
				else throw new Error(`No running agent named ${target}. Use followup_task for a finished agent.`);
				return { content: [{ type: "text", text: `Sent to ${target}.` }], details: undefined };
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

	pi.on("session_shutdown", async () => {
		stopped = true;
		restore?.();
		await team?.close();
	});
}
