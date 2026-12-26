import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.ts";
import { Team, type Agent, type Outcome } from "../src/runtime.mjs";

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => "/current/profile" }));
const hc = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => hc);

const original = { ...process.env };
const tmp: string[] = [];
const shutdown: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const stop of shutdown.splice(0)) await stop();
	vi.restoreAllMocks();
	vi.resetAllMocks();
	for (const key of ["PI_SUB_COMMAND", "PI_SESSION_FILE", "PI_SUB_HC_SESSION"]) {
		if (original[key] === undefined) delete process.env[key];
		else process.env[key] = original[key];
	}
	for (const path of tmp.splice(0)) rmSync(path, { recursive: true, force: true });
});

// Fake only HC. Exercise the real task table, request files, early exits and
// independent lifetimes of terminal events and the live message reader.
function fakeHC() {
	let inbox: PassThrough;
	let events: PassThrough;
	const terminals = new Map<string, string>();
	const event = (type: string, terminal: string, data = {}) =>
		events.write(JSON.stringify({ params: { type, terminal, data } }) + "\n");
	const killed: string[] = [];
	const launches: string[][] = [];
	function finish(terminal: string, outcome: Outcome) {
		writeFileSync(terminals.get(terminal)! + ".answer", JSON.stringify(outcome));
		event("finished", terminal);
	}
	hc.spawn.mockImplementation((_cmd, [op]) => {
		const stdout = new PassThrough();
		if (op === "attach") inbox = stdout;
		else {
			events = stdout;
			events.write('{"terminals":[]}\n');
		}
		return Object.assign(new EventEmitter(), { stdout, kill: () => stdout.end() });
	});
	hc.execFile.mockImplementation((_cmd, [, op, ...args], _opts, done) => {
		let address = "inbox";
		if (op === "kill") killed.push(args[0]);
		if (op === "run" && args.includes("--parent")) {
			launches.push(args);
			address = "t" + launches.length;
			const file = args[args.indexOf("--pi-sub-job") + 1];
			terminals.set(address, file);
			event("created", address, { name: args[args.indexOf("--name") + 1] });
			if (JSON.parse(readFileSync(file, "utf8")).task === "instant") finish(address, { answer: "fast" });
		}
		done(null, { stdout: JSON.stringify({ address }) });
	});
	return { inbox: () => inbox, killed, launches, finish, event, terminals };
}

type Handler = (...args: any[]) => any;
function setup({ saved = true, mode = "tui", request = "" } = {}) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "parent-")));
	tmp.push(cwd);
	mkdirSync(join(cwd, "child"));
	const session = saved ? join(cwd, "parent.jsonl") : undefined;
	const handlers: Record<string, Handler[]> = {};
	const tools: Record<string, any> = {};
	const entries: any[] = [];
	const ctx = {
		mode, cwd, isIdle: () => true,
		sessionManager: { getBranch: () => entries.slice(), getSessionFile: () => session },
		shutdown: vi.fn(),
	};
	const pi = {
		registerFlag: vi.fn(), getFlag: () => request || undefined,
		registerTool(tool: any) { tools[tool.name] = tool; },
		on(name: string, handler: Handler) { (handlers[name] ??= []).push(handler); },
		appendEntry(customType: string, data: Agent) { entries.push({ type: "custom", customType, data }); },
		sendMessage: vi.fn(),
	};
	extension(pi as never);
	function emit(event: string, data = {}) { return handlers[event]?.map(fn => fn(data, ctx)).at(-1); }
	emit("session_start");
	shutdown.push(() => emit("session_shutdown"));
	const call = (name: string, args: object, signal?: AbortSignal) => tools[name].execute("id", args, signal, undefined, ctx);
	return { call, ctx, emit, entries, pi, tools, session };
}

const first = { task_name: "alpha", message: "test", model: "p/m", reasoning_effort: "low", cwd: "child" };
const hub = expect.stringMatching(/^inbox-/);
const more = { target: "alpha", message: "again" };

describe("Pi subagent tools", () => {
	it("shares only live work and resumes by branch-local metadata after the inbox closes", async () => {
		const { launches, finish, killed } = fakeHC();
		const { call, ctx, entries, pi, tools, session } = setup();
		expect(hc.spawn).not.toHaveBeenCalled();
		expect(Object.keys(tools).sort()).toEqual(["followup_task", "send_message", "spawn_agent", "stop_agent"]);
		for (const tool of Object.values(tools)) expect(tool.exposure ?? "direct").toBe("direct");
		const [a, b] = await Promise.all([call("spawn_agent", first), call("spawn_agent", { ...first, task_name: "beta" })]);
		expect(hc.spawn).toHaveBeenCalledTimes(2);
		expect(a.structuredContent).toEqual({ task_name: "alpha", terminal: "t1", session: entries[0].data.session });
		expect(b.structuredContent.terminal).toBe("t2");
		expect(launches[0]).toEqual(expect.arrayContaining(["--agent-dir", "/current/profile", "--no-approve", "--thinking", "low", "--cwd", resolve(ctx.cwd, "child")]));
		expect(JSON.parse(readFileSync(a.structuredContent.session, "utf8")).parentSession).toBe(session);
		expect(entries[0].data).not.toHaveProperty("message");
		await expect(call("followup_task", more)).rejects.toThrow(/running/);
		finish("t1", { answer: "done" });
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: "text", text: "[Agent alpha completed]\ndone" }] }), { deliverAs: "steer", triggerTurn: true }));
		expect(killed).toEqual([]);
		await call("stop_agent", { target: "beta" });
		expect(killed).toEqual(["t2", hub]);
		expect(pi.sendMessage.mock.calls[0][0].content).toHaveLength(1);
		const resumed = await call("followup_task", more);
		expect(resumed.details.session).toBe(a.details.session);
		expect(launches[2]).toEqual(expect.arrayContaining(["--model", "p/m", "--session", a.details.session]));
		expect(entries).toHaveLength(2);
		expect(hc.spawn).toHaveBeenCalledTimes(4);
	});

	it("observes exits even before hc run replies, then releases the last inbox", async () => {
		const { killed } = fakeHC();
		const { call, pi } = setup();
		await call("spawn_agent", { ...first, task_name: "instant" });
		await vi.waitFor(() => expect(pi.sendMessage.mock.calls[0][0].content[0].text).toContain("fast"));
		expect(killed).toEqual([hub]);
	});

	it("requires an unambiguous stop and never targets a foreign terminal", async () => {
		const { killed } = fakeHC();
		const { call, pi } = setup();
		await call("spawn_agent", first);
		for (const bad of [{}, { all: false }, { target: "alpha", all: true }, { target: "t1" }]) {
			await expect(call("stop_agent", bad)).rejects.toThrow();
		}
		expect(killed).toEqual([]);
		await call("stop_agent", { all: true });
		expect(killed).toEqual([hub]);
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("cancels a reserved name during inbox startup without launching it", async () => {
		const { launches, killed } = fakeHC();
		const { call } = setup();
		const launch = call("spawn_agent", first);
		await Promise.all([expect(launch).rejects.toThrow(/Stopped/), call("stop_agent", { target: "alpha" })]);
		expect(launches).toHaveLength(0);
		expect(killed).toEqual([hub]);
	});

	it.each(["lost", "missed"])("reports failures and releases the group if HC events are %s", async kind => {
		const { killed } = fakeHC();
		const { call, pi } = setup();
		await call("spawn_agent", first);
		const stream = hc.spawn.mock.results[1].value;
		if (kind === "lost") stream.emit("close");
		else stream.stdout.write('{"method":"missed","params":{"seq":5,"terminals":[]}}\n');
		await vi.waitFor(() => expect(pi.sendMessage.mock.calls[0][0].content[0].text).toContain("HC event stream closed"));
		expect(killed).toEqual([hub]);
	});

	it("revokes the entire group on reload even when HC cannot be reached", async () => {
		const { terminals } = fakeHC();
		const { call, emit, pi } = setup();
		await call("spawn_agent", first);
		await call("spawn_agent", { ...first, task_name: "beta" });
		const dir = dirname(terminals.get("t1")!);
		expect(existsSync(dir)).toBe(true);
		hc.execFile.mockImplementation((_cmd, _args, _opts, done) => done(new Error("offline")));
		await emit("session_shutdown");
		expect(existsSync(dir)).toBe(false);
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("keeps the worker tracked if a targeted stop fails", async () => {
		const { finish } = fakeHC();
		const { call, pi } = setup();
		await call("spawn_agent", first);
		hc.execFile.mockImplementationOnce((_cmd, _args, _opts, done) => done(new Error("offline")));
		await expect(call("stop_agent", { target: "alpha" })).rejects.toThrow(/hc kill/);
		finish("t1", { answer: "still working" });
		await vi.waitFor(() => expect(pi.sendMessage.mock.calls[0][0].content[0].text).toContain("still working"));
	});

	it("succeeds silently when a targeted stop races with terminal removal", async () => {
		const { event, finish, killed, terminals } = fakeHC();
		const { call, pi } = setup();
		await Promise.all([call("spawn_agent", first), call("spawn_agent", { ...first, task_name: "beta" })]);
		// Alpha wrote its answer and exited before hc kill ran, while its finished event is still in flight.
		writeFileSync(terminals.get("t1")! + ".answer", JSON.stringify({ answer: "too late" }));
		hc.execFile.mockImplementationOnce((_cmd, _args, _opts, done) => done(Object.assign(new Error("exit 3"), {
			stderr: JSON.stringify({ error: { kind: "not_found", message: 'no terminal "t1"' } }),
		})));
		await expect(call("stop_agent", { target: "alpha" })).resolves.toMatchObject({ content: [{ text: "Stopped alpha." }] });
		expect(killed).toEqual([]);
		event("finished", "t1");
		await Promise.resolve();
		expect(pi.sendMessage).not.toHaveBeenCalled();
		finish("t2", { answer: "sibling ok" });
		await vi.waitFor(() => expect(pi.sendMessage.mock.calls[0][0].content.map((item: { text: string }) => item.text)).toEqual(["[Agent beta completed]\nsibling ok"]));
		expect(killed).toEqual([hub]);
	});

	it("frames multiline parent messages as single JSON lines and strips escaped VT codes", async () => {
		const fake = fakeHC();
		const { call, pi } = setup();
		await call("spawn_agent", first);
		const team = new Team(vi.fn());
		const self = { task: "alpha", team: "inbox-X", message: "", hcSession: "test" };
		await team.send("parent", "line 1\nline 2 你好", self);
		const sendCall = hc.execFile.mock.calls.at(-1)?.[1] as string[];
		expect(sendCall.slice(1, 3)).toEqual(["send", "inbox-X"]);
		expect(sendCall[3]).toBe(JSON.stringify("[Message from alpha] line 1\nline 2 你好"));

		const inbox = fake.inbox();
		inbox.write(Buffer.from(
			`[pi-inbox]${JSON.stringify("[Message from alpha] line 1\nline 2 你好")}\n` +
			`[pi-inbox]${JSON.stringify("[Message from beta] \x1b[31mred\x1b[0m")}\n`,
		));
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendMessage.mock.calls[0][0].content.map((item: { text: string }) => item.text)).toEqual([
			"[Message from alpha] line 1\nline 2 你好",
			"[Message from beta] red",
		]);
	});

	it("ignores HC chatter before and after real inbox lines, even across UTF-8 chunks", async () => {
		const fake = fakeHC();
		const { call, pi, emit } = setup();
		await call("spawn_agent", first);
		const inbox = fake.inbox();
		const payload = Buffer.from("\x1b[!p\x1b[=0;1u[pi-inbox][Message from alpha] 你好\r\n" + "[pi-inbox]line\n".repeat(550));
		inbox.write(payload.subarray(0, payload.indexOf("好") + 1));
		inbox.write(payload.subarray(payload.indexOf("好") + 1));
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		const { content } = pi.sendMessage.mock.calls[0][0];
		expect(content).toHaveLength(551);
		expect(content[0].text).toBe("[Message from alpha] 你好");
		emit("message_start", { message: { role: "custom", customType: "pi-sub", content } });
		inbox.write(Buffer.from("\x1b[0m[detached from inbox-abc]\r\n[terminal exited]\n"));
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		inbox.write(Buffer.from("[pi-inbox][Message from alpha] still here\n[pi-inbox][detached from inbox-abc]\n"));
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		expect(pi.sendMessage.mock.calls[1][0].content.map((item: { text: string }) => item.text))
			.toEqual(["[Message from alpha] still here", "[detached from inbox-abc]"]);
	});

	it("rejects duplicate names, an unavailable target, and aborted launches", async () => {
		const { launches } = fakeHC();
		const { call } = setup();
		await Promise.all([
			call("spawn_agent", first),
			expect(call("spawn_agent", first)).rejects.toThrow(/running/),
		]);
		await expect(call("spawn_agent", first)).rejects.toThrow(/exists/);
		await expect(call("spawn_agent", { ...first, task_name: "parent" })).rejects.toThrow(/distinct/);
		await expect(call("send_message", { ...more, target: "other" })).rejects.toThrow(/No running/);
		await expect(call("spawn_agent", { ...first, task_name: "gamma" }, AbortSignal.abort())).rejects.toThrow();
		expect(launches).toHaveLength(1);
	});

	it("does not turn unsaved sessions into saved children, and restores the outer environment", async () => {
		const { launches } = fakeHC();
		process.env.PI_SESSION_FILE = "/outer.jsonl";
		const { call, emit, entries } = setup({ saved: false });
		expect(process.env.PI_SESSION_FILE).toBe("/outer.jsonl");
		expect(JSON.parse(process.env.PI_SUB_COMMAND!)).toEqual([process.execPath, ...process.execArgv, process.argv[1]]);
		const result = await call("spawn_agent", first);
		expect(result.structuredContent).not.toHaveProperty("session");
		expect(launches[0]).toContain("--no-session");
		expect(entries).toHaveLength(0);
		await expect(call("followup_task", more)).rejects.toThrow(/saved/);
		await emit("session_shutdown");
		expect(process.env.PI_SESSION_FILE).toBe("/outer.jsonl");
	});

	it.each(["print", "json"])("never registers background tools in %s mode", (mode) => {
		expect(setup({ mode }).tools).toEqual({});
	});

	it("bounds active terminals even when launched concurrently", async () => {
		const { launches } = fakeHC();
		const { call } = setup();
		const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => call("spawn_agent", { ...first, task_name: "a" + i })));
		expect(results.filter(r => r.status === "fulfilled")).toHaveLength(16);
		expect(launches).toHaveLength(16);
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
		const team = new Team(vi.fn());
		const self = { task: "a", team: "inbox", message: "", hcSession: "test" };
		for (const text of ["\x1b[200~", "x".repeat(8193), "   "]) {
			await expect(team.send("parent", text, self)).rejects.toThrow();
		}
		await expect(team.send("a", "hello", self)).rejects.toThrow();
	});
});
