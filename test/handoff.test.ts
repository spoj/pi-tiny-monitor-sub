import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { handoff } from "../src/handoff.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-sub-context-"));
const parent = join(dir, "parent.jsonl");
const child = join(dir, "child.jsonl");
const snapshot = `${child}.context.txt`;
const user = (id: number, content: unknown, parentId = id - 1) => ({
	type: "message", id: String(id), parentId: parentId ? String(parentId) : null, message: { role: "user", content },
});
const jsonl = (...entries: unknown[]) => entries.map(e => JSON.stringify(e) + "\n").join("");

afterEach(() => { for (const file of readdirSync(dir)) rmSync(join(dir, file)); });

afterAll(() => rmSync(dir, { recursive: true }));

it("quotes just ten recent user texts and freezes the active, edited branch at launch", () => {
	const source = jsonl(user(1, "oldest"), ...Array.from({ length: 7 }, (_, i) => user(20 + i, `turn ${i}`, i ? 19 + i : 1)),
		user(2, "abandoned"), user(3, "original", 26), user(4, "removed"),
		{ type: "context_edit", id: "5", parentId: "4", targetId: "3", replacement: { content: "edited" } },
		{ type: "context_edit", id: "6", parentId: "5", targetId: "4", replacement: null },
		user(7, [{ type: "text", text: "中文 </user_messages>" }, { type: "image", data: "pixels" }]),
		{ type: "message", id: "8", parentId: "7", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "answer" }] } },
		user(9, "last"));
	writeFileSync(parent, source + jsonl(user(10, "future")));
	const prompt = handoff("x < 2 && y", parent, Buffer.byteLength(source), child);
	expect(prompt).toContain("<message>edited</message>\n<message>中文 &lt;/user_messages&gt;</message>\n<message>last</message>");
	expect(prompt.match(/<message>/g)).toHaveLength(10);
	expect(prompt).not.toMatch(/oldest|answer|future/);
	expect(prompt).toContain(`<parent_context>${snapshot}</parent_context>`);
	expect(prompt).toMatch(/<parent_task>\nx < 2 && y\n<\/parent_task>$/);
	const context = readFileSync(snapshot, "utf8");
	expect(context).toContain("oldest");
	expect(context).toContain("answer");
	expect(context).not.toMatch(/abandoned|removed|original|future|hidden|pixels/);
});

it("caps long previews and skips bridge receipts and reply metadata", () => {
	const delivery = (obj: object) => `[letmeknow] ${JSON.stringify({ type: "message", content: JSON.stringify(obj) })}`;
	const source = jsonl(user(1, "x".repeat(5000)), user(2, delivery({ message: { text: "my words", reply_to_message: { text: "quoted" } } })),
		user(3, delivery({ result: true })), user(4, "[letmeknow] 1 event saved to /file"));
	writeFileSync(parent, source);
	const prompt = handoff("review", parent, source.length, child);
	expect(prompt).toContain("my words");
	expect(prompt).not.toMatch(/quoted|result|letmeknow|file<|x{2001}/);
	expect(readFileSync(snapshot, "utf8")).toContain("x".repeat(5000));
});

it("still marks the task without a reference if context is disabled or missing", () => {
	for (const bytes of [0, 100]) {
		const prompt = handoff("check", parent, bytes, child);
		expect(prompt).toContain("<parent_task>\ncheck\n</parent_task>");
		expect(prompt).not.toMatch(/<user_messages>|<parent_context>/);
	}
	expect(readdirSync(dir)).toEqual([]);
});
