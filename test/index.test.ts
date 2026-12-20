import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.ts";
import { Team, send, type Agent, type Outcome } from "../src/runtime.mjs";

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => "/current/profile" }));

const original = { ...process.env };
const tmp: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const key of ["PI_SUB_COMMAND", "PI_SESSION_FILE", "PI_SUB_HC_SESSION"]) {
		if (original[key] === undefined) delete process.env[key];
		else process.env[key] = original[key];
	}
	for (const path of tmp.splice(0)) rmSync(path, { recursive: true, force: true });
});

type Handler = (...args: any[]) => any;
function setup({ session = "/parent.jsonl", mode = "tui", request = "", listener = true } = {}) {
	const handlers: Record<string, Handler[]> = {};
	const tools: Record<string, any> = {};
	const entries: any[] = [];
	const stop = vi.fn();
	const ctx = {
		mode, cwd: resolve("work"), isIdle: () => true,
		sessionManager: { getBranch: () => entries.slice(), getSessionFile: () => session || undefined },
		shutdown: vi.fn(),
	};
	const pi = {
		events: {
			emit: vi.fn((_name, options) => {
				if (listener) options.onStart({ id: "run-1", done: new Promise(() => {}), stop });
			}),
		},
		registerFlag: vi.fn(), getFlag: () => request || undefined,
		registerTool(tool: any) { tools[tool.name] = tool; },
		on(name: string, handler: Handler) { (handlers[name] ??= []).push(handler); },
		appendEntry(customType: string, data: Agent) { entries.push({ type: "custom", customType, data }); },
		sendMessage: vi.fn(),
	};
	extension(pi as never);
	function emit(event: string, data = {}) { return handlers[event].map(fn => fn(data, ctx)).at(-1); }
	emit("session_start");
	const call = (name: string, args: object, signal?: AbortSignal) => tools[name].execute("id", args, signal, undefined, ctx);
	return { call, ctx, emit, entries, pi, stop, tools };
}

function fakeTeam() {
	const work: Array<(result: Outcome) => void> = [];
	const open = vi.spyOn(Team.prototype, "open").mockImplementation(async function (this: Team, observe) {
		this.observer = observe(["hc", "attach", "--observe", this.name], { HC_SESSION: "pi-subs" });
		return this;
	});
	const run = vi.spyOn(Team.prototype, "run").mockImplementation(async ({ cwd, parent, session }) => ({
		terminal: "t" + (work.length + 1), cwd, session: session ?? (parent && "/child.jsonl"),
		result: new Promise(resolve => { work.push(resolve); }),
	}));
	return { run, open, work };
}

const first = { task_name: "alpha", message: "test", model: "p/m", reasoning_effort: "low", cwd: "child" };
const more = { target: "alpha", message: "again" };

describe("Pi subagent tools", () => {
	it("lazily shares the inbox across concurrent calls and stores only child metadata", async () => {
		const { run, open, work } = fakeTeam();
		const { call, ctx, emit, entries, pi, stop, tools } = setup();
		expect(open).not.toHaveBeenCalled();
		expect(Object.keys(tools)).toEqual(["spawn_agent", "send_message", "followup_task"]);
		for (const tool of Object.values(tools)) expect(tool.exposure ?? "direct").toBe("direct");
		const [a, b] = await Promise.all([call("spawn_agent", first), call("spawn_agent", { ...first, task_name: "beta" })]);
		expect(open).toHaveBeenCalledTimes(1);
		expect(pi.events.emit).toHaveBeenCalledWith("pi-tiny-monitor:run", expect.objectContaining({ cwd: ctx.cwd }));
		expect(a.structuredContent).toEqual({ task_name: "alpha", terminal: "t1", monitor: "run-1", session: "/child.jsonl" });
		expect(b.structuredContent.terminal).toBe("t2");
		expect(run.mock.calls[0][0]).toMatchObject({ profile: "/current/profile", parent: "/parent.jsonl", message: "test", cwd: resolve("work/child"), reasoning: "low" });
		expect(entries[0].data).not.toHaveProperty("message");
		await expect(call("followup_task", more)).rejects.toThrow(/running/);
		work[0]({ answer: "done" });
		await Promise.resolve();
		expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: "text", text: "[Agent alpha completed]\ndone" }] }), { deliverAs: "steer", triggerTurn: true });
		await call("followup_task", more);
		expect(run.mock.calls[2][0]).toMatchObject({ task: "alpha", message: "again", session: "/child.jsonl", model: "p/m" });
		expect(entries).toHaveLength(2);
		await emit("session_shutdown");
		expect(stop).toHaveBeenCalledOnce();
		work[1]({ error: "late" });
		await Promise.resolve();
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("ignores HC chatter before and after real inbox lines, even across UTF-8 chunks", async () => {
		fakeTeam();
		const { call, pi, emit } = setup();
		await call("spawn_agent", first);
		const { onData } = pi.events.emit.mock.calls[0][1];
		const payload = Buffer.from("\x1b[!p\x1b[=0;1u[pi-inbox][Message from alpha] 你好\r\n" + "[pi-inbox]line\n".repeat(550));
		onData(payload.subarray(0, payload.indexOf("好") + 1));
		onData(payload.subarray(payload.indexOf("好") + 1));
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		const { content } = pi.sendMessage.mock.calls[0][0];
		expect(content).toHaveLength(551);
		expect(content[0].text).toBe("[Message from alpha] 你好");
		emit("message_start", { message: { role: "custom", customType: "pi-sub", content } });
		onData(Buffer.from("\x1b[0m[detached from inbox-abc]\r\n[terminal exited]\n"));
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		onData(Buffer.from("[pi-inbox][Message from alpha] still here\n[pi-inbox][detached from inbox-abc]\n"));
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		expect(pi.sendMessage.mock.calls[1][0].content.map((item: { text: string }) => item.text))
			.toEqual(["[Message from alpha] still here", "[detached from inbox-abc]"]);
		await emit("session_shutdown");
	});

	it("rejects duplicate names, an unavailable target, and aborted launches", async () => {
		const { run } = fakeTeam();
		const { call, emit } = setup();
		await Promise.all([
			call("spawn_agent", first),
			expect(call("spawn_agent", first)).rejects.toThrow(/running/),
		]);
		await expect(call("spawn_agent", first)).rejects.toThrow(/exists/);
		await expect(call("spawn_agent", { ...first, task_name: "parent" })).rejects.toThrow(/distinct/);
		await expect(call("send_message", { ...more, target: "other" })).rejects.toThrow(/No running/);
		await expect(call("spawn_agent", { ...first, task_name: "gamma" }, AbortSignal.abort())).rejects.toThrow();
		expect(run).toHaveBeenCalledOnce();
		await emit("session_shutdown");
	});

	it("does not turn unsaved sessions into saved children, and restores the outer environment", async () => {
		const { run } = fakeTeam();
		process.env.PI_SESSION_FILE = "/outer.jsonl";
		const { call, emit, entries } = setup({ session: "" });
		expect(process.env.PI_SESSION_FILE).toBeUndefined();
		expect(JSON.parse(process.env.PI_SUB_COMMAND!)).toEqual([process.execPath, ...process.execArgv, process.argv[1]]);
		const result = await call("spawn_agent", first);
		expect(result.structuredContent).not.toHaveProperty("session");
		expect(run.mock.calls[0][0].parent).toBeUndefined();
		expect(entries).toHaveLength(0);
		await expect(call("followup_task", more)).rejects.toThrow(/saved/);
		await emit("session_shutdown");
		expect(process.env.PI_SESSION_FILE).toBe("/outer.jsonl");
	});

	it.each(["print", "json"])("never registers background tools in %s mode", (mode) => {
		expect(setup({ mode }).tools).toEqual({});
	});

	it("explains a missing monitor before launching any worker", async () => {
		const { run } = fakeTeam();
		const { call, emit } = setup({ listener: false });
		await expect(call("spawn_agent", first)).rejects.toThrow(/pi-tiny-monitor/);
		expect(run).not.toHaveBeenCalled();
		await emit("session_shutdown");
	});

	it("bounds active terminals even when launched concurrently", async () => {
		const { run } = fakeTeam();
		const { call, emit } = setup();
		const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => call("spawn_agent", { ...first, task_name: "a" + i })));
		expect(results.filter(r => r.status === "fulfilled")).toHaveLength(16);
		expect(run).toHaveBeenCalledTimes(16);
		await emit("session_shutdown");
	});
});

describe("worker", () => {
	function start() {
		const dir = mkdtempSync(join(tmpdir(), "worker-"));
		tmp.push(dir);
		const file = join(dir, "request");
		writeFileSync(file, JSON.stringify({ message: "study the code", task: "alpha", team: "inbox-X", hcSession: "test" }));
		const h = setup({ request: file });
		const prompt = h.emit("input", { text: "Pi subagent assignment" });
		expect(existsSync(file)).toBe(true);
		h.emit("agent_start");
		return { ...h, file, prompt };
	}

	it("accepts a single fresh assignment, ignores intermediate stops and returns only the final text", async () => {
		const { file, prompt, ctx, emit } = start();
		expect(prompt.text).toMatch(/<parent_task>\nstudy the code\n<\/parent_task>/);
		expect(existsSync(file)).toBe(false);
		expect(emit("input", { text: "steer" })).toBeUndefined();
		const message = { role: "assistant", content: [{ type: "text", text: "partial" }] };
		emit("message_end", { message });
		expect(ctx.shutdown).not.toHaveBeenCalled();
		emit("message_end", { message: { ...message, content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "final" }] } });
		emit("agent_settled", { aborted: false });
		expect(JSON.parse(readFileSync(file + ".answer", "utf8"))).toEqual({ answer: "final" });
		expect(ctx.shutdown).toHaveBeenCalledOnce();
		await emit("session_shutdown");
	});

	it.each([true, false])("reports interruption or provider failure, not a successful answer (aborted=%s)", async aborted => {
		const { file, emit } = start();
		emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "bad model", content: [] } });
		emit("agent_settled", { aborted });
		expect(JSON.parse(readFileSync(file + ".answer", "utf8"))).toEqual({ error: aborted ? "Interrupted" : "bad model" });
		await emit("session_shutdown");
	});

	it("does not send raw controls, giant messages or messages to itself", async () => {
		for (const text of ["\x1b[200~", "x".repeat(8193), "   "]) {
			await expect(send("inbox", "a", "parent", text)).rejects.toThrow();
		}
		await expect(send("inbox", "a", "a", "hello")).rejects.toThrow();
	});
});
