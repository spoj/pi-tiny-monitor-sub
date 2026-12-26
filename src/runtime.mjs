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

const inboxPrefix = "[pi-inbox]";

function plain(line) {
	return stripVTControlCharacters(line).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function decodeInboxLine(raw) {
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed === "string") return plain(parsed);
	} catch {}
	return raw;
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

async function send(team, from, target, message) {
	if (!team || !message.trim()) throw new Error("A live team and a non-empty message are required.");
	if (target === from) throw new Error("Cannot send a message to yourself.");
	if (Buffer.byteLength(message) > 8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(message)) {
		throw new Error("Send plain text up to 8 KiB; use a file for larger messages.");
	}
	const parent = target === "parent";
	const body = `[Message from ${from}] ${message}`;
	// Single-line JSON keeps multiline parent messages intact across the raw PTY relay.
	const args = ["send", ...(parent ? [] : ["--if", "working"]), parent ? team : address(team, target), parent ? JSON.stringify(body) : body];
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

// HC owns worker terminals. Only the shared parent needs a reader for live
// messages; worker exits and answers never go through that reader.
function stream(...args) {
	return spawn("hc", args, { env: hcEnv(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
}

export class Team {
	#inbox;
	#notify;

	constructor(notify) {
		this.#notify = notify;
	}

	get size() { return this.#inbox?.jobs.size ?? 0; }

	async send(target, message, self) {
		if (this.#inbox?.jobs.has(target)) return send(this.#inbox.name, "parent", target, message);
		if (self) return send(self.team, self.task, target, message);
		throw new Error(`No running agent named ${target}. Use followup_task for a finished agent.`);
	}

	async #open(group) {
		const node = process.versions.bun ? "node" : process.execPath;
		const root = await hc("run", "--bg", "--rm", "--name", group.name, "--no-parent",
			"--", node, inbox, String(process.pid), group.dir, inboxPrefix);
		if (this.#inbox !== group) {
			await hc("kill", group.name).catch(() => {});
			throw new Error("Stopped during startup");
		}
		group.root = root.address;
		const observer = stream("attach", "--observe", group.name);
		group.observer = observer;
		createInterface({ input: observer.stdout }).on("line", line => {
			// Ignore HC's own attach and detach notices.
			const start = line.indexOf(inboxPrefix);
			if (start < 0 || group !== this.#inbox) return;
			const text = decodeInboxLine(plain(line.slice(start + inboxPrefix.length)));
			if (text.trim()) this.#notify(text.slice(0, 16384));
		});
		observer.on("error", () => {}).once("close", () => {
			if (group === this.#inbox) this.#notify("Live messages to parent unavailable. Worker results will still arrive.");
		});

		// Subscribe before launching. A fast worker can exit before hc run returns.
		const events = stream("events", "--children-of", root.address);
		group.events = events;
		const ready = Promise.withResolvers();
		const failed = () => {
			const error = "HC event stream closed or incomplete";
			ready.reject(new Error(error));
			void this.#close(group, error);
		};
		events.once("error", failed).once("close", failed);
		createInterface({ input: events.stdout }).on("line", line => {
			let event;
			try { event = JSON.parse(line); } catch { failed(); return; }
			// A missed exit would leave a worker waiting forever after startup.
			if (event.method === "missed") return failed();
			if (Array.isArray(event.terminals)) return ready.resolve();
			const { type, data, terminal } = event.params ?? {};
			for (const job of group.jobs.values()) {
				if (type === "created" && data.name === job.name) job.terminal = terminal;
				if (!terminal || job.terminal !== terminal) continue;
				if (type === "status" && data.status?.state === "blocked") {
					this.#notify(`[Agent ${job.task} blocked in ${terminal}] ${plain(data.status.message ?? "Input required")}`);
				}
				if (type === "finished" || type === "removed" || type === "lost") job.exit.resolve(data);
			}
		});
		const timer = setTimeout(() => ready.reject(new Error("Timed out subscribing to HC")), 10_000);
		try { await ready.promise; } finally { clearTimeout(timer); }
	}

	async run({ task, message, cwd, model, reasoning, tools, session, parent, command, profile, signal }) {
		if (!message.trim()) throw new Error("An assignment is required.");
		if (session && !existsSync(session)) throw new Error(`Saved child session not found: ${session}`);
		signal?.throwIfAborted();
		cwd = realpathSync(cwd);

		// Reserve the name before the first await, including during shared startup.
		const group = this.#inbox ??= {
			name: "inbox-" + randomUUID().slice(0, 18), dir: mkdtempSync(join(tmpdir(), "pi-agents-")), jobs: new Map(),
		};
		if (group.jobs.has(task)) throw new Error(`${task} is running. Use send_message to steer it.`);
		const name = address(group.name, task);
		const job = { task, name, exit: Promise.withResolvers() };
		group.jobs.set(task, job);
		const file = join(group.dir, randomUUID());
		job.result = this.#wait(group, job, file);
		let saved, submitted = false;
		try {
			await (group.ready ??= this.#open(group));
			signal?.throwIfAborted();
			if (job.stopped || this.#inbox !== group) throw new Error("Stopped during startup");
			const request = { task, message, team: group.name, hcSession: hcEnv().HC_SESSION };
			writeFileSync(file, JSON.stringify(request), { flag: "wx", mode: 0o600 });
			saved = session ?? newSession(parent, cwd);
			submitted = true;
			const worker = await hc("run", "--bg", "--rm", "--no-notify", "--parent", group.name,
				"--name", name, "--cwd", cwd, "--", ...command, ...(profile ? ["--agent-dir", profile] : []),
				"-e", extension, "--pi-sub-job", file, "--no-approve",
				...(saved ? ["--session", saved] : ["--no-session"]),
				...(model ? ["--model", model] : []),
				...(reasoning ? ["--thinking", reasoning] : []),
				...(tools !== undefined ? ["--tools", tools] : []),
				"Pi subagent assignment");
			job.terminal = worker.address;
			signal?.throwIfAborted();
			if (job.stopped) throw new Error("Stopped during launch");
			return { terminal: worker.address, session: saved, cwd, result: job.result };
		} catch (error) {
			if (submitted && this.#inbox === group) await hc("kill", job.terminal ?? name).catch(() => {});
			if (!session && saved && !job.terminal) remove(saved);
			job.exit.resolve({ error: "Launch failed" });
			await job.result;
			throw error;
		}
	}

	async #wait(group, job, file) {
		const startup = setTimeout(() => {
			if (!existsSync(file)) return;
			job.exit.resolve({ error: "Pi did not start within 90 seconds. Check the worker profile, credentials and model." });
			void hc("kill", job.terminal ?? job.name).catch(() => {});
		}, 90_000);
		try {
			const exit = await job.exit.promise;
			if (job.stopped) return;
			if (exit.error) return { error: exit.error };
			if (existsSync(file + ".answer")) return JSON.parse(readFileSync(file + ".answer", "utf8"));
			const status = exit.signal ? "signal " + exit.signal : "exit " + exit.exit_code;
			return { error: `Worker ended without a result (${exit.reason ?? "removed"}, ${status}).` };
		} catch (error) {
			return { error: `Could not read worker result: ${error.message}` };
		} finally {
			clearTimeout(startup);
			remove(file);
			remove(file + ".answer");
			group.jobs.delete(job.task);
			if (!group.jobs.size) void this.#close(group);
		}
	}

	// Removing the directory revokes the HC parent's lease even if HC is
	// unreachable and Pi itself stays alive (e.g. /reload).
	#close(group, error) {
		if (group !== this.#inbox) return;
		this.#inbox = undefined;
		for (const job of group.jobs.values()) {
			if (!error) job.stopped = true;
			job.exit.resolve({ error });
		}
		group.events?.kill();
		group.observer?.kill();
		remove(group.dir);
		if (group.root) return hc("kill", group.name).catch(() => {});
	}

	async stop(target) {
		const group = this.#inbox;
		if (target === undefined) return group && this.#close(group);
		const job = group?.jobs.get(target);
		if (!job) throw new Error(`No running agent named ${target}.`);
		job.stopped = true;
		if (job.terminal) {
			try { await hc("kill", job.terminal); }
			catch (error) {
				if (group.jobs.get(target) === job && error.detail?.kind !== "not_found") {
					job.stopped = false;
					throw error;
				}
			}
			job.exit.resolve({});
		}
		await job.result;
	}
}
