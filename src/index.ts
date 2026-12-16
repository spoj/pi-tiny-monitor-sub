import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handoff } from "./handoff.ts";

const bin = fileURLToPath(new URL("../bin", import.meta.url));

export default function piTinyMonitorSub(pi: ExtensionAPI): void {
	let restore: (() => void) | undefined;
	let mode = process.env.PI_SUB_MODE;
	const bytes = mode === "context" ? Number(process.env.PI_SUB_PARENT_BYTES) : 0;
	delete process.env.PI_SUB_MODE;
	delete process.env.PI_SUB_PARENT_BYTES;
	if (mode) pi.on("input", (event, ctx) => {
		if (!mode) return;
		mode = undefined;
		const parent = ctx.sessionManager.getHeader()?.parentSession;
		return { action: "transform", text: handoff(event.text, parent, bytes, ctx.sessionManager.getSessionFile()), images: event.images };
	});

	pi.on("session_start", (_event, ctx) => {
		// Node reads and writes Windows' Path through PATH.
		const previous = ["PI_SESSION_FILE", "PI_SUB_COMMAND", "PATH"].map((key) => [key, process.env[key]] as const);
		// A nested pi-sub inherits its parent's PATH. Keep one copy of our bin at the front.
		const path = process.env.PATH?.split(delimiter) ?? [];
		process.env.PATH = [bin, ...path.filter((entry) => entry !== bin)].join(delimiter);
		// A Bun-compiled Pi is its own entry: argv[1] names a file inside the binary, which a child would take for a prompt.
		const script = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(process.argv[1]) ? [] : [process.argv[1]];
		const sessionFile = ctx.sessionManager.getSessionFile();
		// A missing parent file must not turn a private session into a saved child.
		process.env.PI_SUB_COMMAND = JSON.stringify([process.execPath, ...process.execArgv, ...script, ...(sessionFile ? [] : ["--no-session"])]);
		// Also expose the parent to commands launched outside Pi's built-in shell tools.
		if (sessionFile) process.env.PI_SESSION_FILE = sessionFile;
		else delete process.env.PI_SESSION_FILE;
		restore = () => {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};
	});

	pi.on("session_shutdown", () => {
		restore?.();
		restore = undefined;
	});
}
