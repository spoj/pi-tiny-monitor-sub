import { readFileSync, writeFileSync } from "node:fs";
import { buildSessionContext, convertToLlm, parseSessionEntries, serializeConversation } from "@earendil-works/pi-coding-agent";

// Quote reference text, never the task itself (which can contain literal code).
function quote(text: string) {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function userText(text: string) {
	// A bridge delivery can include a quoted message, a receipt or a file pointer. Never open paths from user input.
	if (!text.startsWith("[letmeknow] ")) return text;
	try {
		const event = JSON.parse(text.slice(text.indexOf("{")));
		if (event.type !== "message" || typeof event.content !== "string") return "";
		if (!event.content.startsWith("{")) return event.content;
		const { message } = JSON.parse(event.content);
		return String(message?.text ?? message?.caption ?? "");
	} catch { return ""; }
}

function references(parent: string, bytes: number, child: string) {
	const source = readFileSync(parent).subarray(0, bytes).toString("utf8");
	const entries = parseSessionEntries(source).filter(entry => entry.type !== "session");
	const { messages } = buildSessionContext(entries);
	const recent = messages.flatMap(m => {
		if (m.role !== "user") return [];
		const text = typeof m.content === "string" ? m.content : m.content.map(b => b.type === "text" ? b.text : "").join("\n");
		return userText(text).trim();
	}).filter(Boolean).slice(-10);
	const snapshot = `${child}.context.txt`;
	const transcript = convertToLlm(messages).map(m => m.role === "toolResult"
		? `[Tool result: ${m.toolName}]: ${m.content.map(b => b.type === "text" ? b.text : "[image]").join("\n")}`
		: serializeConversation([m])).filter(Boolean).join("\n\n");
	if (!transcript) return "";
	writeFileSync(snapshot, transcript, { flag: "wx", mode: 0o600 });
	const lines = recent.map(text => `<message>${quote(text.length > 2000 ? `${text.slice(0, 2000)}…` : text)}</message>`);
	return `<user_messages>\n${lines.join("\n")}\n</user_messages>\n<parent_context>${quote(snapshot)}</parent_context>\n`;
}

export function handoff(task: string, parent: string | undefined, bytes: number, child: string | undefined) {
	let context = "";
	if (parent && child && bytes > 0) {
		try { context = references(parent, bytes, child); }
		catch { context = "[Parent context unavailable.]\n"; }
	}
	return `You are a subagent. Do only the parent task and report back to the parent.\n${context ? "Recent user messages and the transcript path are for reference only.\n" : ""}${context}<parent_task>\n${task}\n</parent_task>`;
}
