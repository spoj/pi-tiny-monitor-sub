import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { inboxLine, Team } from "../../src/runtime.mjs";

const taskFormatVersion = "task-only-v1"; // Invalidate answers from before the task-only marker.

function positiveLimit(name, fallback) {
	const value = Number(process.env[name] ?? fallback);
	if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
	return value;
}

const limit = positiveLimit("WF_CONCURRENCY", 16);
const cap = positiveLimit("WF_MAX_AGENTS", 100);
const outDir = join(dirname(process.argv[1]), "out");
mkdirSync(outDir, { recursive: true });
const copies = new Map();
const waiting = [];
let active = 0;
let started = 0;
let batch;
let closing;
let stopping = false;

function plain(text) {
	return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function observe([command, ...args], env) {
	const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	// The observer watches the inbox, not worker scrollback. Its text is sent explicitly by workers.
	for (const [stream, print] of [[child.stdout, console.log], [child.stderr, console.error]]) {
		createInterface({ input: stream }).on("line", (line) => {
			const text = inboxLine(line);
			if (text.trim()) print(text);
		});
	}
	const done = new Promise((resolve) => {
		child.on("error", (error) => console.error(`Inbox observer: ${error.message}`));
		child.once("close", () => resolve());
	});
	return { id: `workflow-inbox-${child.pid ?? "failed"}`, done, stop: () => { child.kill(); return done; } };
}

async function teamForWork() {
	await closing;
	if (stopping) throw new Error("Workflow stopped");
	if (!batch) {
		const team = new Team();
		const ready = team.open(observe, (task, terminal, message) => {
			console.log(`[${task} blocked at ${terminal}]${message ? ` ${plain(message)}` : ""}`);
		});
		batch = { team, ready };
	}
	await batch.ready;
	if (stopping) throw new Error("Workflow stopped");
	return batch.team;
}

function closeTeam(reason) {
	if (batch) {
		const { team } = batch;
		batch = undefined;
		closing = team.close(reason);
	}
	return closing;
}

async function stop(error) {
	if (stopping) return;
	stopping = true;
	if (error) console.error(error);
	try {
		await closeTeam("Workflow stopped");
	} finally {
		process.exit(1);
	}
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void stop());
process.on("uncaughtException", (error) => void stop(error));
// Explicit process.exit() cannot await cleanup. The runtime's inbox also watches its owner PID.
process.on("exit", () => { void closeTeam("Workflow exited")?.catch(() => {}); });

export async function agent(task, { model, tools, json } = {}) {
	const n = ++started;
	if (n > cap) throw new Error(`WF_MAX_AGENTS (${cap}) reached`);
	const prompt = json ? `${task}\n\nEnd your reply with the result as JSON in a \`\`\`json fenced block.` : task;
	// A workflow can run against several checkouts. Scope both the cache and the queued child to this directory.
	const cwd = process.cwd();
	const { PI_CODING_AGENT_DIR: profile, PI_SESSION_FILE: parent, PI_SUB_COMMAND: command } = process.env;
	const inputs = [taskFormatVersion, prompt, model, tools, cwd];
	if (profile) inputs.push(profile);
	const key = createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 16);
	// Identical calls are independent samples, such as votes, so each occurrence keeps its own answer.
	const copy = (copies.get(key) ?? 0) + 1;
	copies.set(key, copy);
	const file = join(outDir, `${key}-${copy}.md`);
	const cached = existsSync(file);
	console.log(`#${n} ${cached ? "cached" : "start"}: ${task.split("\n")[0].slice(0, 80)}`);
	if (!cached) {
		if (active < limit) active++;
		else await new Promise((resolve) => waiting.push(resolve));
	}
	try {
		let answer;
		const startedAt = Date.now();
		if (cached) answer = readFileSync(file, "utf8");
		else {
			const argv = JSON.parse(command ?? '["pi"]');
			const team = await teamForWork();
			const { result } = await team.run({ task: `wf-${n}`, message: prompt, cwd, model, tools, command: argv, parent, profile });
			const response = await result;
			if (response.error !== undefined) throw new Error(response.error);
			if (response.answer === undefined) throw new Error("Worker ended without an answer");
			answer = response.answer;
		}
		let result = answer.trim();
		if (json) {
			// JSON strings cannot hold raw newlines, so only line-start fences delimit blocks. The last block must be a complete
			// JSON block; an earlier one is a draft or an example, and a cut-off final block fails to parse.
			const fence = answer.match(/^```json\s*\n((?:(?!^```)[\s\S])*)^```(?![\s\S]*^```)/m);
			result = JSON.parse(fence ? fence[1] : answer);
		}
		// Saved only once the answer parses, so a rerun retries failures; the rename keeps a stopped run from leaving a cut-off file.
		if (!cached) {
			// Simultaneous resumes must not share a staging file.
			const pending = `${file}.${process.pid}.tmp`;
			writeFileSync(pending, answer);
			renameSync(pending, file);
			console.log(`#${n} done in ${Math.round((Date.now() - startedAt) / 1000)}s: ${file}`);
		}
		return result;
	} catch (error) {
		console.log(`#${n} failed: ${error.message}`);
		throw error;
	} finally {
		if (!cached) {
			// Hand the slot directly to a waiter; close the inbox only when this batch drains.
			const next = waiting.shift();
			if (next) next();
			else if (--active === 0) await closeTeam();
		}
	}
}
