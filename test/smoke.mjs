// Real HC + Pi integration, an isolated profile and a deterministic loopback
// model. No credentials or external model access required. Run with node.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = process.argv[2] || join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const root = mkdtempSync(join(tmpdir(), "ps-"));
const profile = join(root, "agent");
const token = randomBytes(4).toString("hex");
const session = "sub" + token;
const env = {
	PATH: process.env.PATH, HOME: root, USERPROFILE: root, LANG: "C.UTF-8", SHELL: "/bin/sh",
	TEMP: root, TMP: root, TMPDIR: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
	XDG_RUNTIME_DIR: join(root, "run"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
	APPDATA: join(root, "roaming"), LOCALAPPDATA: join(root, "local"),
	PI_OFFLINE: "1", PI_CODING_AGENT_DIR: profile, PI_SUB_HC_SESSION: session, HC_SESSION: "outer" + token,
};
for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "USERNAME", "USER"]) if (process.env[key]) env[key] = process.env[key];
for (const dir of [profile, env.XDG_RUNTIME_DIR, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { mode: 0o700 });
const run = (args, core = session) => execFileSync("hc", args, {
	cwd: root, encoding: "utf8", timeout: 6000, env: { ...env, HC_SESSION: core }, stdio: ["ignore", "pipe", "pipe"],
});
const list = (core) => JSON.parse(run(["ls", "--all", "--json"], core)).terminals;
const content = (message) => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(p => p.text ?? "").join("\n");
const spawnWorker = (task_name, message, options) => ["spawn_agent", { task_name, message, ...options }];
const parallelWorkers = (...workers) => ["codemode", { code: `return await Promise.all([
	${workers.map(([name, args]) => `tools.${name}(${JSON.stringify(args)})`).join(",\n")}
]);` }];

// Each test prompt produces a single tool call. Held worker responses let the
// driver prove overlap and cancel a live task without depending on model timing.
const parentCalls = {
	"PARENT-SECRET": spawnWorker("alpha", "FIRST", { model: "local/fixture" }),
	CONTINUE: ["followup_task", { target: "alpha", message: "SECOND" }],
	"HOLD-ALPHA": ["followup_task", { target: "alpha", message: "PARK-ALPHA" }],
	SURVIVOR: spawnWorker("survivor", "WAIT-SURVIVOR"),
	"STOP-ALPHA": ["stop_agent", { target: "alpha" }],
	PARALLEL: parallelWorkers(spawnWorker("beta", "RECEIVE"), spawnWorker("sender", "SENDER")),
	STEER: ["send_message", { target: "beta", message: "FROM-PARENT" }],
	EXTERNAL: spawnWorker("external", "PARK-EXTERNAL"),
	"PARK-TWO": parallelWorkers(spawnWorker("one", "PARK-ONE"), spawnWorker("two", "PARK-TWO")),
	"STOP-ALL": ["stop_agent", { all: true }],
	HALT: spawnWorker("halted", "PARK-HALT"),
	CRASH: spawnWorker("stuck", "PARK-CRASH"),
};
const requests = [];
const receiver = Promise.withResolvers();
const steering = Promise.withResolvers();
const survivor = Promise.withResolvers();
const server = createServer(async (req, res) => {
	let data = "";
	for await (const part of req) data += part;
	const { messages, model, tools } = JSON.parse(data);
	const last = messages.at(-1);
	const assignment = messages.filter(m => m.role === "user").map(content)
		.findLast(text => text.includes("<parent_task>"))?.match(/<parent_task>\n([^\n]+)\n<\/parent_task>/)?.[1];
	const id = String(requests.push({ messages, assignment, tools }));
	let delta = { role: "assistant", content: "OK" };
	function tool(name, args) {
		delta = { role: "assistant", tool_calls: [{ index: 0, id: "call_" + id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
	}
	if (assignment?.startsWith("PARK-")) {
		await once(res, "close");
		return;
	}
	switch (assignment) {
		case "FIRST":
			if (last.role === "tool") delta.content = "RESULT-ALPHA";
			else tool("send_message", { target: "parent", message: "HELLO-FROM-ALPHA\nsecond line 你好" });
			break;
		case "SECOND":
			delta.content = "RETURN:" + (messages.map(content).some(text => text.includes("RESULT-ALPHA")) ? "retained" : "forgot");
			break;
		case "WAIT-SURVIVOR":
			await survivor.promise;
			delta.content = "SURVIVOR-FINISHED";
			break;
		case "RECEIVE": {
			const text = messages.map(content).join("\n");
			if (text.includes("FROM-SIBLING") && text.includes("FROM-PARENT")) delta.content = "STEERED";
			else if (messages.filter(m => m.role === "tool").length > 4) delta.content = "MISSED-A-MESSAGE";
			else {
				receiver.resolve();
				await steering.promise;
				await sleep(300);
				// Force a turn boundary to let Pi consume its steering queue.
				tool("read", { path: join(profile, "settings.json") });
			}
			break;
		}
		case "SENDER":
			await receiver.promise;
			if (last.role === "tool") delta.content = "SENDER-FINISHED: " + content(last);
			else tool("send_message", { target: "beta", message: "FROM-SIBLING" });
			break;
		default:
			if (assignment?.startsWith("BENCHMARK")) {
				await sleep(500);
				delta.content = "RESULT-WORKFLOW";
			} else if (last?.role === "user" && Object.hasOwn(parentCalls, content(last))) tool(...parentCalls[content(last)]);
	}
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const [block, reason] of [[delta, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
		const part = { id: "chatcmpl-" + id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: block, finish_reason: reason }] };
		res.write("data: " + JSON.stringify(part) + "\n\n");
	}
	res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
writeFileSync(join(profile, "settings.json"), JSON.stringify({
	extensions: [join(repo, "src/index.ts")], defaultProvider: "local", defaultModel: "fixture",
	defaultTools: ["+codemode"], retry: { enabled: false },
}));
writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: {
	local: { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", apiKey: "dummy", api: "openai-completions",
	models: [{ id: "fixture", name: "fixture", contextWindow: 128000, maxTokens: 4096 }] },
} }));

const logs = [];
let child;
function start(...flags) {
	child = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", ...flags], {
		cwd: root, env, stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr.on("data", data => console.error(String(data).slice(0, 300)));
	child.stdout.setEncoding("utf8");
	let pending = "";
	child.stdout.on("data", chunk => {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop();
		for (const line of lines) logs.push(JSON.parse(line));
	});
}
function prompt(message) {
	const since = logs.length;
	child.stdin.write(JSON.stringify({ type: "prompt", message, streamingBehavior: "followUp" }) + "\n");
	return since;
}
async function until(check, label, timeout = 20000) {
	const deadline = Date.now() + timeout;
	while (true) {
		const result = check();
		if (result) return result;
		if (Date.now() > deadline) throw new Error("Timeout waiting for " + label);
		await sleep(80);
	}
}
function received(text, since = 0) {
	return logs.slice(since).some(e => e.type === "message_start" && e.message?.role === "custom" && content(e.message).includes(text));
}
async function doneTool(since, name) {
	const event = await until(() => logs.slice(since).find(e => e.type === "tool_execution_end" && e.toolName === name), name);
	assert(!event.isError, `${name}: ${content(event.result)}`);
	return event.result;
}
async function launched(since, name, task, saved = true) {
	const result = await doneTool(since, name);
	const data = result.structuredContent ?? result.details;
	assert.deepEqual(Object.keys(data).sort(), [...(saved ? ["session"] : []), "task_name", "terminal"]);
	assert.equal(data.task_name, task);
	assert.equal(typeof data.terminal, "string");
	if (saved) assert(existsSync(data.session));
	return data;
}
const working = (assignment) => until(() => requests.some(r => r.assignment === assignment), `${assignment} model request`);
const empty = (label, timeout) => until(() => !list().length, label, timeout);
async function stop(force = false) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return [child?.exitCode, child?.signalCode];
	const done = once(child, "exit");
	if (force) child.kill("SIGKILL");
	else child.stdin.end();
	const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
	try { return await done; } finally { clearTimeout(timer); }
}

// Match only the observer spawned by this test's RPC child in the scratch HC
// session. Killing the sibling `hc events` process would test a different failure.
function observerPid() {
	const pids = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
	return pids.map(Number).find(pid => {
		try {
			const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
			return argv[1] === "attach" && argv.includes("--observe") &&
				readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HC_SESSION=${session}`);
		} catch (error) {
			if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
			return false;
		}
	});
}

try {
	start();
	const first = prompt("PARENT-SECRET");
	const alpha = await launched(first, "spawn_agent", "alpha");
	await until(() => received("RESULT-ALPHA") && received("[Message from alpha] HELLO-FROM-ALPHA\nsecond line 你好"), "worker result and atomic multiline live message");
	const names = requests.find(r => !r.assignment).tools.map(t => t.function.name);
	assert(names.includes("stop_agent") && !names.some(name => name.startsWith("monitor")));
	assert(!requests.some(r => r.assignment && JSON.stringify(r.messages).includes("PARENT-SECRET")));
	assert.equal(list(env.HC_SESSION).length, 0);
	await empty("automatic inbox close after alpha");
	const header = JSON.parse(readFileSync(alpha.session, "utf8").split("\n")[0]);
	assert(existsSync(header.parentSession));
	assert.deepEqual(await stop(), [0, null]);

	start("--session", header.parentSession);
	const resumed = await launched(prompt("CONTINUE"), "followup_task", "alpha");
	assert.equal(resumed.session, alpha.session);
	await until(() => received("RETURN:retained"), "resumed child retains its original answer");
	await empty("automatic inbox close after follow-up");

	const parked = await launched(prompt("HOLD-ALPHA"), "followup_task", "alpha");
	const peer = await launched(prompt("SURVIVOR"), "spawn_agent", "survivor");
	await Promise.all([working("PARK-ALPHA"), working("WAIT-SURVIVOR")]);
	const terminals = list();
	const hub = terminals.find(t => t.address === parked.terminal)?.parent;
	assert(hub && terminals.some(t => t.address === hub));
	assert.equal(terminals.find(t => t.address === peer.terminal)?.parent, hub);
	assert.equal(list(env.HC_SESSION).length, 0);
	const targeted = prompt("STOP-ALPHA");
	assert.equal(content(await doneTool(targeted, "stop_agent")), "Stopped alpha.");
	await until(() => !list().some(t => t.address === parked.terminal), "only alpha removed");
	assert(list().some(t => t.address === peer.terminal), "targeted stop killed the sibling");
	if (process.platform === "linux" && existsSync(`/proc/${child.pid}/task/${child.pid}/children`)) {
		const pid = await until(observerPid, "live message observer");
		process.kill(pid, "SIGKILL");
		await until(() => received("Live messages to parent unavailable", targeted) ||
			logs.slice(targeted).some(e => e.method === "notify" && e.message?.includes("Live messages to parent unavailable")), "observer loss reported");
		assert(list().some(t => t.address === peer.terminal), "observer exit killed the sibling");
	}
	survivor.resolve();
	await until(() => received("SURVIVOR-FINISHED", targeted), "sibling completes after targeted stop and observer loss");
	assert(!received("Agent survivor failed", targeted));
	await empty("inbox closes after surviving worker");

	await doneTool(prompt("PARALLEL"), "codemode");
	await until(() => received("SENDER-FINISHED: Sent to beta."), "sibling steering");
	await doneTool(prompt("STEER"), "send_message");
	steering.resolve();
	await until(() => received("STEERED") || received("MISSED-A-MESSAGE"), "both steering messages");
	assert(received("STEERED"));
	await empty("parallel agents and inbox removed");

	const external = await launched(prompt("EXTERNAL"), "spawn_agent", "external");
	await working("PARK-EXTERNAL");
	try { run(["kill", external.terminal]); }
	catch (error) {
		// --rm can win the race against hc kill's response.
		if (error.status !== 3 || !error.stderr.includes("was removed")) throw error;
	}
	await until(() => received("Agent external failed"), "external terminal exit reported");
	await empty("inbox closes after external cancellation");

	await doneTool(prompt("PARK-TWO"), "codemode");
	await Promise.all([working("PARK-ONE"), working("PARK-TWO")]);
	assert.equal(list().filter(t => t.parent).length, 2);
	assert.equal(content(await doneTool(prompt("STOP-ALL"), "stop_agent")), "Stopped all agents.");
	await empty("stop all removed both workers and the inbox");

	await launched(prompt("HALT"), "spawn_agent", "halted");
	await working("PARK-HALT");
	assert.deepEqual(await stop(), [0, null]);
	await empty("graceful parent shutdown with active worker");
	start("--no-session");
	await launched(prompt("CRASH"), "spawn_agent", "stuck", false);
	await working("PARK-CRASH");
	assert.deepEqual(await stop(true), [null, "SIGKILL"]);
	await empty("crash cleanup", 5000);
	assert(!received("[detached from") && !received("[pi-inbox]"), "HC observer output leaked into Pi messages");
	console.log("PASS: isolated agents without monitor, live messaging, saved follow-up, targeted and team stop, idle inbox, shutdown and crash cleanup");

	const count = Number(process.env.PI_SMOKE_SCALE ?? 2);
	assert(Number.isSafeInteger(count) && count > 0, "PI_SMOKE_SCALE must be a positive integer");
	const file = join(root, "workflow.mjs");
	const helper = pathToFileURL(join(repo, "skills/workflow/wf.mjs")).href;
	writeFileSync(file, `import { agent } from ${JSON.stringify(helper)};
		const answers = await Promise.all(Array.from({length:${count}}, (_,i) => agent("BENCHMARK " + i, {tools: "read"})));
		if (!answers.every(a => a === "RESULT-WORKFLOW")) throw new Error("Bad result");
	`);
	const startTime = Date.now();
	const wf = spawn(process.execPath, [file], { cwd: root, stdio: ["ignore", "ignore", "inherit"],
		env: { ...env, PI_SUB_COMMAND: JSON.stringify([process.execPath, cli]) } });
	const done = once(wf, "exit");
	let peak = 0;
	const sample = setInterval(() => { peak = Math.max(peak, list().filter(t => t.parent).length); }, 300);
	const deadline = setTimeout(() => wf.kill("SIGKILL"), 180_000);
	try { assert.deepEqual(await done, [0, null]); } finally { clearInterval(sample); clearTimeout(deadline); }
	assert.equal(readdirSync(join(root, "out")).length, count);
	assert(peak <= 16);
	await empty("workflow cleanup");
	console.log(`PASS: ${count} workflow workers, peak ${peak} active in ${(Date.now() - startTime) / 1000}s, no terminals left`);
} catch (error) {
	console.error("Requests:", requests.map(r => r.assignment ?? "parent").slice(-20));
	console.error("Events:", logs.filter(e => ["tool_execution_end", "extension_error", "response"].includes(e.type) ||
		(e.type === "message_start" && e.message?.role === "custom")).slice(-12));
	try {
		for (const { address, name, state } of list()) console.error(address, name, state, run(["read", address]).slice(-1100));
	} catch (diagnostic) { console.error(diagnostic.message); }
	throw error;
} finally {
	await stop();
	server.closeAllConnections();
	server.close();
	for (const core of [session, env.HC_SESSION]) {
		try { run(["server", "stop"], core); } catch {}
	}
	rmSync(root, { recursive: true, force: true });
}
