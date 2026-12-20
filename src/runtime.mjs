// The extension and workflow scripts share this launcher. One team owns one
// HC inbox, one event subscription and a terminal per active task.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const exec = promisify(execFile);
const inbox = fileURLToPath(new URL("./inbox.mjs", import.meta.url));
const extension = fileURLToPath(new URL("./index.ts", import.meta.url));

// HC mixes terminal output and attach/detach notices. Only the inbox marks
// its lines, including continuations of a multiline message.
const inboxPrefix = "[pi-inbox]";
export function inboxLine(line) {
	const start = line.indexOf(inboxPrefix);
	if (start < 0) return "";
	return stripVTControlCharacters(line.slice(start + inboxPrefix.length)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function hcEnv() {
	// Terminal IDs repeat across cores. Never accidentally address the caller's
	// socket, identify as a same-numbered worker, or auto-parent across sessions.
	return {
		...process.env,
		HC_SESSION: process.env.PI_SUB_HC_SESSION || "pi-subs",
		HC_TERMINAL_ID: undefined, HC_TERMINAL_SOCKET: undefined, HC_SCOPE: undefined, HC_SOCKET: undefined,
	};
}

async function hc(...args) {
	try {
		const { stdout } = await exec("hc", ["--json", ...args], { env: hcEnv(), windowsHide: true, timeout: 30_000 });
		return JSON.parse(stdout);
	} catch (error) {
		if (error.code === "ENOENT") throw new Error("Install herdr-core (hc) on PATH to use Pi subagents.");
		// execFile's default error includes argv, possibly a private message.
		const stderr = error.stderr?.trim();
		let detail;
		try { detail = JSON.parse(stderr).error; } catch {}
		const failure = new Error(`hc ${args[0]}: ${detail?.message || stderr || error.code || "failed"}`);
		throw Object.assign(failure, { detail });
	}
}

// Never accept a raw terminal address from a tool. HC names are unique within
// the shared core, whereas task names only have to be unique within a team.
function address(team, task) {
	return "pi-" + createHash("sha256").update(JSON.stringify([team, task])).digest("hex").slice(0, 24);
}

export async function send(team, from, target, message) {
	if (!team || !message.trim()) throw new Error("A live team and a non-empty message are required.");
	if (target === from) throw new Error("Cannot send a message to yourself.");
	if (Buffer.byteLength(message) > 8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(message)) {
		throw new Error("Send plain text up to 8 KiB; use a file for larger messages.");
	}
	const parent = target === "parent";
	const args = ["send", ...(parent ? [] : ["--if", "working"]), parent ? team : address(team, target), `[Message from ${from}] ${message}`];
	// Fresh Pi TUIs can keep repainting past HC's first startup grace period.
	// Retry only when HC explicitly guarantees it has not typed anything.
	const deadline = Date.now() + 16_000;
	while (true) {
		try { await hc(...args); return; }
		catch (error) {
			const { kind, message, hint } = error.detail ?? {};
			if (kind !== "unavailable" || !message?.includes("still starting") || !hint?.includes("nothing was typed") || Date.now() >= deadline) throw error;
			await sleep(200);
		}
	}
}

function remove(file) {
	// Do not let a Windows file lock throw out of an event callback.
	try { rmSync(file, { force: true, recursive: true, maxRetries: 3, retryDelay: 25 }); }
	catch (error) { console.error(`Pi subagent cleanup: ${error.message}`); }
}

function newSession(parentSession, cwd) {
	if (!parentSession) return;
	const id = randomUUID();
	const timestamp = new Date().toISOString();
	const dir = dirname(parentSession);
	const file = join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const header = { type: "session", version: 3, id, timestamp, cwd, parentSession };
	writeFileSync(file, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
	return file;
}

export class Team {
	name = "inbox-" + randomUUID().slice(0, 18);
	dir = mkdtempSync(join(tmpdir(), "pi-agents-"));
	jobs = new Map();
	closed = false;

	// Wait for the subscription's initial snapshot before launching even the
	// first worker. A very short-lived terminal can finish before run returns.
	async open(observe, onBlocked) {
		try {
			const node = process.versions.bun ? "node" : process.execPath;
			const root = await hc("run", "--bg", "--rm", "--name", this.name, "--no-parent",
				"--", node, inbox, String(process.pid), this.dir, inboxPrefix);
			this.root = root.address;
			if (this.closed) {
				await hc("kill", this.name).catch(() => {});
				throw new Error("Team closed during startup");
			}
			this.observer = observe(["hc", "attach", "--observe", this.name], hcEnv());
			this.observer.done.then(() => this.close("Inbox monitor stopped"));
			const events = spawn("hc", ["events", "--children-of", this.root], {
				env: hcEnv(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
			});
			this.events = events;
			await new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Timed out subscribing to HC")), 10_000);
				const failed = () => {
					clearTimeout(timer);
					reject(new Error("HC event stream closed"));
					void this.close("HC event stream closed");
				};
				events.once("error", failed).once("close", failed);
				createInterface({ input: events.stdout }).on("line", (line) => {
					let event;
					try { event = JSON.parse(line); } catch { failed(); return; }
					if (Array.isArray(event.terminals)) {
						clearTimeout(timer);
						resolve();
						return;
					}
					const { type, data, terminal } = event.params ?? {};
					if (type === "created") {
						const job = this.jobs.get(data.name);
						if (job) job.terminal = terminal;
						return;
					}
					const job = [...this.jobs.values()].find((job) => job.terminal === terminal);
					if (!job) return;
					if (type === "status" && data.status?.state === "blocked") onBlocked(job.task, terminal, data.status.message);
					if (type === "finished" || type === "removed" || type === "lost") job.finish(data);
				});
			});
			return this;
		} catch (error) {
			await this.close("Inbox startup failed");
			throw error;
		}
	}

	async run({ task, message, cwd, model, reasoning, tools, session, parent, command, profile, signal }) {
		if (this.closed) throw new Error("Agent team is closed");
		if (!message.trim()) throw new Error("An assignment is required.");
		if (session && !existsSync(session)) throw new Error(`Saved child session not found: ${session}`);
		signal?.throwIfAborted();
		const name = address(this.name, task);
		if (this.jobs.has(name)) throw new Error(`${task} is already running`);
		cwd = realpathSync(cwd);
		const file = join(this.dir, randomUUID());
		const request = { task, message, team: this.name, hcSession: hcEnv().HC_SESSION };
		let saved;
		try {
			writeFileSync(file, JSON.stringify(request), { flag: "wx", mode: 0o600 });
			saved = session ?? newSession(parent, cwd);
		} catch (error) {
			remove(file);
			throw error;
		}
		const args = [
			...command, ...(profile ? ["--agent-dir", profile] : []),
			"-e", extension, "--pi-sub-job", file, "--no-approve",
			...(saved ? ["--session", saved] : ["--no-session"]),
			...(model ? ["--model", model] : []),
			...(reasoning ? ["--thinking", reasoning] : []),
			...(tools !== undefined ? ["--tools", tools] : []),
			"Pi subagent assignment",
		];
		// Neither prompts nor answers go through the terminal's rendered scrollback,
		// argv limits, the monitor's flood limiter or a shell.
		let finish;
		const result = new Promise((resolve) => {
			finish = (exit, error) => {
				if (this.jobs.get(name) !== job) return;
				this.jobs.delete(name);
				clearTimeout(startup);
				try {
					if (error) resolve({ error });
					else if (existsSync(file + ".answer")) resolve(JSON.parse(readFileSync(file + ".answer", "utf8")));
					else resolve({ error: `Worker ended without a result (${exit.reason ?? "removed"}, ${exit.signal ? "signal " + exit.signal : "exit " + exit.exit_code}).` });
				} catch (e) {
					resolve({ error: `Could not read worker result: ${e.message}` });
				} finally {
					remove(file);
					remove(file + ".answer");
				}
			};
		});
		const startup = setTimeout(() => {
			if (existsSync(file)) {
				finish({}, "Pi did not start within 90 seconds. Check the worker profile, credentials and model.");
				void hc("kill", job.terminal ?? name).catch(() => {});
			}
		}, 90_000);
		const job = { task, finish };
		this.jobs.set(name, job);
		try {
			const worker = await hc("run", "--bg", "--rm", "--no-notify", "--parent", this.name,
				"--name", name, "--cwd", cwd, "--", ...args);
			job.terminal = worker.address;
			signal?.throwIfAborted();
			if (this.closed) throw new Error("Team closed during launch");
			return { terminal: worker.address, session: saved, cwd, result };
		} catch (error) {
			await hc("kill", name).catch(() => {});
			finish({}, "Launch failed");
			if (!session && saved && !job.terminal) remove(saved);
			throw error;
		}
	}

	close(reason = "Team stopped") {
		return this.closing ??= this.shutdown(reason);
	}

	async shutdown(reason) {
		this.closed = true;
		for (const job of this.jobs.values()) job.finish({}, reason);
		this.events?.kill();
		await Promise.allSettled([
			this.observer?.stop(),
			this.root ? hc("kill", this.name) : undefined,
		]);
		remove(this.dir);
	}
}
