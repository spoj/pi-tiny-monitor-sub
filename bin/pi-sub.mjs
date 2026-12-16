// Runs pi with the calling Pi session recorded as parentSession.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const parent = process.env.PI_SESSION_FILE;
// The extension exports how the parent Pi was launched; `pi` itself is a .cmd shim on Windows, which spawn cannot run.
const [command, ...prefix] = JSON.parse(process.env.PI_SUB_COMMAND ?? '["pi"]');
const argv = process.argv.slice(2);
const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
const flags = argv.slice(0, end);
const args = argv.filter((arg, i) => i >= end || arg !== "--fresh");
// Pin the handoff before Pi starts. The extension wraps the assembled input (argv, files or stdin).
const saved = parent && !flags.includes("--no-session");
const bytes = saved && !flags.includes("--fresh") ? statSync(parent, { throwIfNoEntry: false })?.size : 0;
const env = { ...process.env, PI_SUB_MODE: bytes ? "context" : "fresh", PI_SUB_PARENT_BYTES: String(bytes ?? 0) };
let sessionFile;
if (saved) {
	const id = randomUUID();
	const timestamp = new Date().toISOString();
	const file = join(dirname(parent), `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	// Pi matches sessions by its physical cwd, so record the real path rather than a symlinked one.
	const header = { type: "session", version: 3, id, timestamp, cwd: realpathSync(process.cwd()), parentSession: parent };
	// Pi creates the directory lazily, so it may not exist before the first user message.
	mkdirSync(dirname(parent), { recursive: true, mode: 0o700 });
	writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
	sessionFile = file;
	args.unshift("--session", file);
}
// Only a launch failure leaves a header we still own. Never erase a session after Pi started.
function failed(error) {
	if (sessionFile) rmSync(sessionFile, { force: true });
	console.error(`pi-sub: ${error.message}`);
	process.exit(1);
}

let child;
try {
	child = spawn(command, [...prefix, ...args], { stdio: "inherit", env });
} catch (error) {
	failed(error);
}
child.once("spawn", () => {
	if (sessionFile && env.PI_TINY_MONITOR_RUN) console.error(`pi-sub session: ${sessionFile}`);
	sessionFile = undefined;
});
child.on("error", failed);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 1));
