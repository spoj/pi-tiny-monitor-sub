import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const workflowModule = fileURLToPath(new URL("../skills/workflow/wf.mjs", import.meta.url));
const observerScript = `console.log("\x1b[32m[pi-inbox][Message from wf-1] hello\x1b[0m"); console.log("[detached from inbox-abc]");`;
// Stands in for the shared runtime, not Pi or HC. Keep an inbox handle alive until close().
const mockRuntime = `
export { inboxLine } from ${JSON.stringify(new URL("../src/runtime.mjs", import.meta.url).href)};
import { appendFileSync } from "node:fs";
const log = (event, request) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ event, request }) + "\\n");
const fence = (value) => "\\n\`\`\`json\\n" + JSON.stringify(value) + "\\n\`\`\`\\n";
let sequence = 0;
export class Team {
	jobs = new Map();
	async open(observe, onBlocked) {
		log("open");
		this.inbox = setInterval(() => {}, 1000);
		this.onBlocked = onBlocked;
		await new Promise((resolve) => setTimeout(resolve, 20));
		if (process.env.FAKE_OBSERVE) {
			this.observer = observe([process.execPath, "-e", ${JSON.stringify(observerScript)}], process.env);
			await this.observer.done;
		}
		this.ready = true;
	}
	async run(request) {
		if (!this.ready || this.closed) throw new Error("Team is not open");
		log("start", request);
		if (process.env.FAKE_LAUNCH_ERROR) throw new Error("startup failed");
		const { task, message } = request;
		const [word] = message.split(/\\s/);
		if (word === "blocked") this.onBlocked(task, "t1", "Needs input");
		const id = process.pid * 1000 + ++sequence;
		const answers = {
			json: "draft" + fence(1) + "final" + fence({ pid: id }),
			quoted: fence({ quote: "a \`\`\`json\\n block" }) + "Done.",
			cut: fence({ draft: true }) + "final\\n\`\`\`json\\n{",
		};
		const result = new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.jobs.delete(timer);
				log("end");
				resolve(word === "fail" ? { error: "boom" } : { answer: answers[word] ?? word + " " + id });
			}, word === "slow" ? 1000 : 40);
			this.jobs.set(timer, resolve);
		});
		return { result, terminal: "t1", session: request.parent ? "child.jsonl" : undefined };
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		log("close");
		clearInterval(this.inbox);
		for (const [timer, resolve] of this.jobs) {
			clearTimeout(timer);
			resolve({ error: "Team stopped" });
		}
		this.jobs.clear();
		await this.observer?.stop();
	}
}
`;

type Request = { task: string; message: string; cwd: string; model?: string; tools?: string; command: string[]; parent?: string; profile?: string };
type Entry = { event: "open" | "end" | "close" } | { event: "start"; request: Request };
let directory: string;

function setup() {
	directory = mkdtempSync(join(tmpdir(), "wf-"));
	const pkg = join(directory, "package");
	const wf = join(pkg, "skills", "workflow", "wf.mjs");
	mkdirSync(join(pkg, "skills", "workflow"), { recursive: true });
	mkdirSync(join(pkg, "src"));
	copyFileSync(workflowModule, wf);
	// Use real source for wf.mjs, with a sibling mock runtime inside the temporary package.
	writeFileSync(join(pkg, "src", "runtime.mjs"), mockRuntime);
	const log = join(directory, "log.jsonl");
	const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry);
	const requests = () => calls().flatMap((entry) => entry.event === "start" ? [entry.request] : []);
	let output = "";
	return {
		// Runs the body as a workflow script and returns the JSON its last output line prints.
		run(body: string, env: Record<string, string> = {}) {
			writeFileSync(log, "");
			writeFileSync(join(directory, "workflow.mjs"), `import { agent } from ${JSON.stringify(pathToFileURL(wf).href)};\n${body}`);
			const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_SESSION_FILE: undefined, PI_SUB_COMMAND: undefined, PI_CODING_AGENT_DIR: undefined, FAKE_LOG: log, ...env };
			output = execFileSync(process.execPath, [join(directory, "workflow.mjs")], { cwd: directory, encoding: "utf8", env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 });
			return JSON.parse(output.trim().split("\n").at(-1)!);
		},
		calls,
		requests,
		tasks: () => requests().map(({ message }) => message),
		stdout: () => output,
	};
}

const settle = (calls: string) => `const results = await Promise.allSettled([${calls}]);
console.log(JSON.stringify(results.map((result) => (result.status === "fulfilled" ? result.value : { error: result.reason.message }))));`;

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("wf agent()", () => {
	it("shares an inbox, limits concurrency and passes model, tools and the unmodified task", () => {
		const { run, calls, requests } = setup();
		const long = `long ${"x".repeat(200_000)}\r\n --fresh "café" \t\n`;
		const results = run(settle(`agent("one", { model: "p/m:low", tools: "" }), agent("two"), agent("three"), agent("four"), agent(${JSON.stringify(long)})`), { WF_CONCURRENCY: "2" });
		expect(results).toEqual(["one", "two", "three", "four", "long"].map((word) => expect.stringMatching(new RegExp(`^${word} \\d+$`))));
		let running = 0;
		let peak = 0;
		for (const { event } of calls()) peak = Math.max(peak, (running += event === "start" ? 1 : event === "end" ? -1 : 0));
		expect(peak).toBe(2);
		expect(calls().map(({ event }) => event).filter((event) => event === "open" || event === "close")).toEqual(["open", "close"]);
		expect(requests().map(({ task }) => task)).toEqual(["wf-1", "wf-2", "wf-3", "wf-4", "wf-5"]);
		expect(requests().at(-1)?.message).toBe(long);
		expect(requests()[0]).toEqual({ task: "wf-1", message: "one", cwd: realpathSync(directory), command: ["pi"], model: "p/m:low", tools: "" });
	});

	it("passes the parent link and profile alongside a task-only prompt, and reuses the answer from another parent", () => {
		const { run, calls, requests } = setup();
		const parent = join(directory, "first.jsonl");
		const otherParent = join(directory, "second.jsonl");
		writeFileSync(parent, "conversation must not be read by the workflow");
		const options = { PI_SUB_COMMAND: JSON.stringify(["node", "pi.mjs"]), PI_CODING_AGENT_DIR: "profile" };
		const body = settle('agent("same")');
		const first = run(body, { ...options, PI_SESSION_FILE: parent });
		expect(requests()).toEqual([{ task: "wf-1", message: "same", cwd: realpathSync(directory), command: ["node", "pi.mjs"], profile: "profile", parent }]);
		expect(run(body, { ...options, PI_SESSION_FILE: otherParent })).toEqual(first);
		expect(calls()).toEqual([]);
	});

	it("reports a launch failure for a large prompt and still closes the team", () => {
		const { run, calls } = setup();
		const [result] = run(settle('agent("x".repeat(2_000_000))'), { FAKE_LAUNCH_ERROR: "1" });
		expect(result).toEqual({ error: "startup failed" });
		expect(calls().map(({ event }) => event)).toEqual(["open", "start", "close"]);
	});

	it("forwards blocked notices and explicit messages without terminal escapes", () => {
		const { run, stdout } = setup();
		run(settle('agent("blocked")'), { FAKE_OBSERVE: "1" });
		expect(stdout()).toContain("[wf-1 blocked at t1] Needs input\n");
		expect(stdout()).toContain("[Message from wf-1] hello\n");
		expect(stdout()).not.toContain("\x1b");
		expect(stdout()).not.toContain("detached from");
		expect(stdout()).not.toContain("[pi-inbox]");
	});

	it("reopens for a later batch after releasing an idle inbox", () => {
		const { run, calls } = setup();
		run(`await agent("one"); await agent("two"); console.log("null");`);
		expect(calls().map(({ event }) => event)).toEqual(["open", "start", "end", "close", "open", "start", "end", "close"]);
	});

	it("resolves to the answer's final JSON block and rejects failures, other answers, and calls past WF_MAX_AGENTS", () => {
		const { run, tasks } = setup();
		const [json, quoted, cut, text, fail, over] = run(
			settle(`agent("json", { json: true }), agent("quoted", { json: true }), agent("cut", { json: true }), agent("text", { json: true }), agent("fail"), agent("over")`),
			{ WF_MAX_AGENTS: "5" },
		);
		expect(tasks()).toContain("json\n\nEnd your reply with the result as JSON in a ```json fenced block.");
		expect(json).toEqual({ pid: expect.any(Number) });
		expect(quoted).toEqual({ quote: "a ```json\n block" });
		expect(cut).toEqual({ error: expect.stringMatching(/JSON/) });
		expect(text).toEqual({ error: expect.stringMatching(/JSON/) });
		expect(fail).toEqual({ error: "boom" });
		expect(over).toEqual({ error: "WF_MAX_AGENTS (5) reached" });
	});

	it("includes cached calls in WF_MAX_AGENTS without opening an inbox", () => {
		const { run, calls } = setup();
		const body = settle('agent("one"), agent("two")');
		const first = run(body);
		expect(run(body, { WF_MAX_AGENTS: "1" })).toEqual([first[0], { error: "WF_MAX_AGENTS (1) reached" }]);
		expect(calls()).toEqual([]);
	});

	it("reruns only new, changed, and failed calls, keeping one answer per identical call", () => {
		const { run, tasks } = setup();
		const body = settle(`agent("same"), agent("same"), agent("model", { model: "p/m" }), agent("tools", { tools: "read" }), agent("task"), agent("fail")`);
		const first = run(body);
		expect(first[0]).not.toBe(first[1]);
		expect(run(body)).toEqual(first);
		expect(tasks()).toEqual(["fail"]);
		run(body.replace("p/m", "p/n").replace('"read"', '"bash"').replace('agent("task")', 'agent("text")').replace('agent("fail")', 'agent("fail"), agent("new")'));
		expect(tasks().sort()).toEqual(["fail", "model", "new", "text", "tools"]);
	});

	it("ignores cache entries for the old bare-prompt format", () => {
		const { run, tasks } = setup();
		const profile = "test-profile";
		const oldInputs = ["same", null, null, realpathSync(directory), profile];
		const oldKey = createHash("sha256").update(JSON.stringify(oldInputs)).digest("hex").slice(0, 16);
		const out = join(directory, "out");
		mkdirSync(out);
		writeFileSync(join(out, `${oldKey}-1.md`), "old answer");
		expect(run(settle('agent("same")'), { PI_CODING_AGENT_DIR: profile })).toEqual([expect.stringMatching(/^same /)]);
		expect(tasks()).toEqual(["same"]);
	});

	it("leaves another writer's unfinished cache entry alone", () => {
		const { run } = setup();
		const body = settle('agent("same")');
		run(body);
		const dir = join(directory, "out");
		const file = join(dir, readdirSync(dir)[0]!);
		renameSync(file, file + ".tmp");
		const pending = readFileSync(file + ".tmp", "utf8");
		run(body);
		expect(readFileSync(file + ".tmp", "utf8")).toBe(pending);
		expect(readFileSync(file, "utf8")).toMatch(/^same /);
	});

	it("does not reuse one checkout's answers in another directory", () => {
		const { run, tasks } = setup();
		const body = settle('agent("same")');
		const first = run(body);
		run('process.chdir("out");' + body);
		expect(tasks()).toEqual(["same"]);
		expect(run(body)).toEqual(first);
		expect(tasks()).toEqual([]);
	});

	it("keeps cached answers separate across Pi profiles", () => {
		const { run, tasks } = setup();
		const body = settle('agent("same")');
		const first = run(body, { PI_CODING_AGENT_DIR: "one" });
		run(body, { PI_CODING_AGENT_DIR: "two" });
		expect(tasks()).toEqual(["same"]);
		expect(run(body, { PI_CODING_AGENT_DIR: "one" })).toEqual(first);
		expect(tasks()).toEqual([]);
	});

	it.each([["WF_CONCURRENCY", "0"], ["WF_CONCURRENCY", "1.5"], ["WF_MAX_AGENTS", "oops"]])("rejects invalid %s=%s", (name, value) => {
		const { run, calls } = setup();
		expect(() => run(settle('agent("one")'), { [name]: value })).toThrow(`${name} must be a positive integer`);
		expect(calls()).toEqual([]);
	});

	it("stops in-flight children when the workflow exits early", () => {
		const { run, calls } = setup();
		expect(() => run(`await Promise.all([agent("fail"), agent("slow")]);`)).toThrow("boom");
		expect(calls().map(({ event }) => event)).toEqual(["open", "start", "start", "end", "close"]);
	});
});
