import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Assignment, Outcome } from "./runtime.mjs";

// An ordinary interactive Pi, including its normal queue, retries and compaction.
// Only the first prompt is replaced. A follow-up opens this worker's own session.
export function worker(pi: ExtensionAPI, hasChildren: () => boolean) {
	let assignment: Assignment | undefined;
	let file: string | undefined;
	let accepted = false;
	let last: Outcome | undefined;
	pi.registerFlag("pi-sub-job", { type: "string", description: "Internal Pi subagent launch request" });
	pi.on("session_start", () => {
		const path = pi.getFlag("pi-sub-job");
		if (typeof path !== "string") return;
		file = path;
		assignment = JSON.parse(readFileSync(file, "utf8")) as Assignment;
		process.env.PI_SUB_HC_SESSION = assignment.hcSession;
	});
	pi.on("input", (event) => {
		if (!assignment || !file || accepted) return;
		const { task, message } = assignment;
		accepted = true;
		return { action: "transform", images: event.images, text: `You are subagent "${task}". Your final answer goes to your parent.\n\n<parent_task>\n${message}\n</parent_task>` };
	});
	pi.on("agent_start", () => {
		// Input precedes model/auth preflight. Leave the startup timeout armed
		// until Pi actually starts working, not just when it reads the prompt.
		if (accepted && file) rmSync(file, { force: true });
		last = undefined;
	});
	pi.on("message_end", ({ message }) => {
		if (!accepted || message.role !== "assistant") return;
		const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
		last = message.stopReason === "error" || message.stopReason === "aborted"
			? { error: message.errorMessage || message.stopReason }
			: { answer: text };
	});
	pi.on("agent_settled", ({ aborted }, ctx) => {
		if (!accepted || !file || (!aborted && hasChildren())) return;
		const outcome = aborted ? { error: "Interrupted" } : last ?? { error: "Pi settled without an answer" };
		try {
			writeFileSync(file + ".answer", JSON.stringify(outcome), { flag: "wx", mode: 0o600 });
		} finally {
			ctx.shutdown();
		}
	});
	return () => assignment;
}
