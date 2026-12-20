// Real HC + Pi integration, an isolated profile and a deterministic loopback
// model. No credentials or model/network access required. Run with node.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const monitor = resolve(repo, "../pi-tiny-monitor/src/index.ts");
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
const requests = [];
const server = createServer(async (req, res) => {
	let data = "";
	for await (const part of req) data += part;
	const { messages, tools, model } = JSON.parse(data);
	const history = JSON.stringify(messages);
	const asWorker = history.includes("<parent_task>");
	const text = messages.map(m => typeof m.content === "string" ? m.content : m.content?.map(p => p.text).join("")).join("\n");
	const id = String(requests.push({ messages, model, asWorker }));
	let delta = { role: "assistant", content: "OK" };
	function tool(name, args) {
		delta = { role: "assistant", tool_calls: [{ index: 0, id: "call_" + id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
	}
	if (asWorker) {
		if (text.includes("HANG")) await sleep(40_000, null, { ref: false });
		if (text.includes("SECOND")) delta.content = "RETURN:" + (text.includes("FIRST") ? "retained" : "forgot");
		else if (!history.includes("call_") && text.includes("FIRST")) tool("send_message", { target: "parent", message: "HELLO-FROM-ALPHA" });
		else delta.content = "RESULT-" + (text.includes("FIRST") ? "ALPHA" : "BETA");
	} else if (messages.at(-1)?.role === "user") {
		if (text.endsWith("PARENT-SECRET")) {
			tool("spawn_agent", { task_name: "alpha", message: "FIRST", model: "local/fixture" });
		} else if (text.endsWith("CONTINUE")) {
			tool("followup_task", { target: "alpha", message: "SECOND" });
		} else if (text.endsWith("CRASH")) {
			tool("spawn_agent", { task_name: "stuck", message: "HANG" });
		}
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
	extensions: [monitor, join(repo, "src/index.ts")], defaultProvider: "local", defaultModel: "fixture",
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
	createInterface({ input: child.stdout }).on("line", line => {
		const event = JSON.parse(line);
		if (event.type === "tool_execution_end" || (event.type === "response" && !event.success)) {
			console.log(event.toolName ?? "response", JSON.stringify(event.result?.content ?? event.error)?.slice(0, 290));
		}
		if (event.type === "message_start" && event.message?.role === "custom") console.log("notification", JSON.stringify(event.message.content).slice(0, 250));
		logs.push(event);
	});
}
function prompt(message) { child.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n"); }
async function until(check, label, timeout = 20000) {
	const deadline = Date.now() + timeout;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timeout waiting for " + label);
		await sleep(80);
	}
}
const received = text => logs.some(e => e.type === "message_start" && e.message?.role === "custom" && JSON.stringify(e.message.content).includes(text));
async function stop(force) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const done = once(child, "exit");
	if (force) child.kill("SIGKILL");
	else child.stdin.end();
	const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
	await done;
	clearTimeout(timer);
}
try {
	start();
	prompt("PARENT-SECRET");
	await until(() => received("RESULT-ALPHA"), "worker result");
	await until(() => received("HELLO-FROM-ALPHA"), "agent message");
	assert.equal(list(env.HC_SESSION).length, 0);
	assert(requests.some(r => r.asWorker));
	assert(!requests.filter(r => r.asWorker).some(r => JSON.stringify(r).includes("PARENT-SECRET")));
	await until(() => logs.at(-1)?.type === "agent_settled", "settled");
	const data = logs.find(e => e.type === "tool_execution_end" && e.toolName === "spawn_agent").result.details;
	const header = JSON.parse(readFileSync(data.session, "utf8").split("\n")[0]);
	assert(existsSync(header.parentSession));
	await stop();
	await until(() => !list().length, "normal shutdown");
	start("--session", header.parentSession);
	prompt("CONTINUE");
	await until(() => received("RETURN:retained"), "resumed child");
	await until(() => logs.at(-1)?.type === "agent_settled", "settled");
	prompt("CRASH");
	await until(() => requests.some(r => r.asWorker && JSON.stringify(r).includes("HANG")), "crash fixture started");
	await stop(true);
	await until(() => !list().length, "crash cleanup", 5000);
	console.log("PASS: fresh context, HC messaging, saved follow-up, isolation, normal shutdown and crash cleanup");
} catch (error) {
	console.error("Requests:", requests.map(r => r.asWorker ? "worker" : "parent").slice(-20));
	console.error("Events:", logs.slice(-10).map(e => e.type));
	for (const { address, name, status } of list()) {
		console.error(address, name, status, run(["read", address]).slice(-1100));
	}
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
