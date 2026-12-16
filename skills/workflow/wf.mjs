import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const piSub = fileURLToPath(new URL("../../bin/pi-sub.mjs", import.meta.url));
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
const children = new Set();
const waiting = [];
let active = 0;
let started = 0;

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));
process.on("exit", () => {
	for (const child of children) child.kill("SIGTERM");
});

export async function agent(task, { model, tools, json } = {}) {
	const n = ++started;
	if (n > cap) throw new Error(`WF_MAX_AGENTS (${cap}) reached`);
	const prompt = json ? `${task}\n\nEnd your reply with the result as JSON in a \`\`\`json fenced block.` : task;
	// A workflow can run against several checkouts. Scope both the cache and the queued child to this directory.
	const cwd = process.cwd();
	const inputs = [taskFormatVersion, prompt, model, tools, cwd];
	if (process.env.PI_CODING_AGENT_DIR) inputs.push(process.env.PI_CODING_AGENT_DIR);
	const key = createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 16);
	// Identical calls are independent samples, such as votes, so each occurrence keeps its own answer.
	const copy = (copies.get(key) ?? 0) + 1;
	copies.set(key, copy);
	const file = join(outDir, `${key}-${copy}.md`);
	const cached = existsSync(file);
	console.log(`#${n} ${cached ? "cached" : "start"}: ${task.split("\n")[0].slice(0, 80)}`);
	try {
		let answer = "";
		if (cached) answer = readFileSync(file, "utf8");
		else {
			// A finishing agent hands its slot straight to the next waiter, so `active` never exceeds `limit`.
			if (active < limit) active++;
			else await new Promise((resolve) => waiting.push(resolve));
			try {
				const startedAt = Date.now();
				// Pi reads piped stdin as the prompt, which keeps long tasks clear of argv limits.
				const child = spawn(process.execPath, [piSub, "--fresh", "-p", ...(model ? ["--model", model] : []), ...(tools === undefined ? [] : ["--tools", tools])], { cwd });
				children.add(child);
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (chunk) => (answer += chunk));
				child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
				// Pi can fail before reading a long prompt. Wait for its exit status and stderr rather than reporting EPIPE.
				let stdinError;
				const code = await new Promise((resolve, reject) => {
					child.on("error", reject).on("close", resolve);
					child.stdin.on("error", (error) => (stdinError = error)).end(prompt);
				}).finally(() => children.delete(child));
				if (code !== 0) throw new Error(`exit ${code}: ${stderr.trim().slice(-300)}`);
				if (stdinError) throw stdinError;
				console.log(`#${n} done in ${Math.round((Date.now() - startedAt) / 1000)}s: ${file}`);
			} finally {
				const next = waiting.shift();
				if (next) next();
				else active--;
			}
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
		}
		return result;
	} catch (error) {
		console.log(`#${n} failed: ${error.message}`);
		throw error;
	}
}
