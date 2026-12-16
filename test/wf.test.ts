import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const wf = pathToFileURL(fileURLToPath(new URL("../skills/workflow/wf.mjs", import.meta.url))).href;
// Stands in for Pi: reads the task from stdin, logs it around a short wait, then answers according to its first word.
const fakePi = `
import { appendFileSync } from "node:fs";
let task = "";
for await (const chunk of process.stdin.setEncoding("utf8")) task += chunk;
const [word] = task.split(/\\s/);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(["start", process.argv.slice(2), task, process.env.PI_SUB_MODE]) + "\\n");
await new Promise((resolve) => setTimeout(resolve, word === "slow" ? 1000 : 300));
appendFileSync(process.env.FAKE_LOG, JSON.stringify(["end"]) + "\\n");
if (word === "fail") {
	console.error("boom");
	process.exit(1);
}
const fence = (value) => "\\n\`\`\`json\\n" + JSON.stringify(value) + "\\n\`\`\`\\n";
const answers = {
	json: "draft" + fence(1) + "final" + fence({ pid: process.pid }),
	quoted: fence({ quote: "a \`\`\`json\\n block" }) + "Done.",
	cut: fence({ draft: true }) + "final\\n\`\`\`json\\n{",
};
console.log(answers[word] ?? word + " " + process.pid);
`;
let directory: string;

function setup() {
	directory = mkdtempSync(join(tmpdir(), "wf-"));
	const pi = join(directory, "pi.mjs");
	const log = join(directory, "log.jsonl");
	writeFileSync(pi, fakePi);
	const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as [string, string[], string, string | null]);
	return {
		// Runs the body as a workflow script and returns the JSON its last output line prints.
		run(body: string, env: Record<string, string> = {}) {
			writeFileSync(log, "");
			writeFileSync(join(directory, "workflow.mjs"), `import { agent } from ${JSON.stringify(wf)};\n${body}`);
			const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_SESSION_FILE: undefined, PI_SUB_MODE: undefined, PI_SUB_COMMAND: JSON.stringify([process.execPath, pi]), FAKE_LOG: log, ...env };
			const output = execFileSync(process.execPath, [join(directory, "workflow.mjs")], { cwd: directory, encoding: "utf8", env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
			return JSON.parse(output.trim().split("\n").at(-1)!);
		},
		calls,
		tasks: () => calls().filter(([event]) => event === "start").map(([, , task]) => task),
	};
}

const settle = (calls: string) => `const results = await Promise.allSettled([${calls}]);
console.log(JSON.stringify(results.map((result) => (result.status === "fulfilled" ? result.value : { error: result.reason.message }))));`;

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("wf agent()", () => {
	it("limits concurrency and runs fresh without a parent, passing model, tools and the unmodified task", () => {
		const { run, calls } = setup();
		const long = `long ${"x".repeat(200_000)}\r\n --fresh "café" \t\n`;
		const results = run(settle(`agent("one", { model: "p/m:low", tools: "" }), agent("two"), agent("three"), agent("four"), agent(${JSON.stringify(long)})`), { WF_CONCURRENCY: "2" });
		expect(results).toEqual(["one", "two", "three", "four", "long"].map((word) => expect.stringMatching(new RegExp(`^${word} \\d+$`))));
		let running = 0;
		let peak = 0;
		const log = calls();
		for (const [event] of log) peak = Math.max(peak, (running += event === "start" ? 1 : -1));
		expect(peak).toBeLessThanOrEqual(2);
		expect(log.some(([, , task]) => task === long)).toBe(true);
		expect(log.find(([, , task]) => task === "one")).toEqual(["start", ["-p", "--model", "p/m:low", "--tools", ""], "one", "fresh"]);
	});

	it("keeps a parent link without inheriting conversation and reuses the answer from another parent", () => {
		const { run, calls } = setup();
		const [parent, otherParent] = ["first", "second"].map((content) => {
			const file = join(directory, `${content}.jsonl`);
			const timestamp = new Date(0).toISOString();
			const header = { type: "session", version: 3, id: randomUUID(), timestamp, cwd: realpathSync(directory) };
			const message = { type: "message", id: "a1b2c3d4", parentId: null, timestamp, message: { role: "user", content, timestamp: 0 } };
			writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
			return file;
		});
		const body = settle('agent("same")');
		const first = run(body, { PI_SESSION_FILE: parent, PI_SUB_MODE: "context" });
		const [, args, task, mode] = calls()[0]!;
		expect(run(body, { PI_SESSION_FILE: otherParent })).toEqual(first);
		expect(calls()).toEqual([]);
		expect(args.slice(0, 2)).toEqual(["--session", expect.any(String)]);
		const entries = readFileSync(args[1]!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries).toEqual([expect.objectContaining({ type: "session", parentSession: parent })]);
		expect(task).toBe("same");
		expect(args.slice(2)).toEqual(["-p"]);
		expect(mode).toBe("fresh");
	});

	it("reports the child's error when it exits before reading a large prompt", () => {
		const { run } = setup();
		const command = [process.execPath, "-e", 'console.error("startup failed"); process.exitCode = 2;', "--"];
		const [result] = run(settle('agent("x".repeat(2_000_000))'), { PI_SUB_COMMAND: JSON.stringify(command) });
		expect(result).toEqual({ error: "exit 2: startup failed" });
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
		expect(fail).toEqual({ error: "exit 1: boom" });
		expect(over).toEqual({ error: "WF_MAX_AGENTS (5) reached" });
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
		const { run, tasks } = setup();
		expect(() => run(settle('agent("one")'), { [name]: value })).toThrow(`${name} must be a positive integer`);
		expect(tasks()).toEqual([]);
	});

	it("stops in-flight children when the workflow exits early", async () => {
		const { run, calls } = setup();
		expect(() => run(`await Promise.all([agent("fail"), agent("slow")]);`)).toThrow();
		await new Promise((resolve) => setTimeout(resolve, 900));
		expect(calls().filter(([event]) => event === "end")).toHaveLength(1);
	});
});
