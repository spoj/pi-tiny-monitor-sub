import { execFileSync } from "node:child_process";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import piTinyMonitorSub from "../src/index.ts";

const bin = fileURLToPath(new URL("../bin", import.meta.url));
const keys = ["PATH", "PI_SESSION_FILE", "PI_SUB_COMMAND", "PI_SUB_MODE", "PI_SUB_PARENT_BYTES"];
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

function setup(sessionFile: string | undefined) {
	const pi = { on: vi.fn() };
	piTinyMonitorSub(pi as never);
	const handlers = Object.fromEntries(pi.on.mock.calls.map(([name, handler]) => [name, handler]));
	const ctx = { sessionManager: { getSessionFile: () => sessionFile } };
	return { start: () => handlers.session_start({}, ctx), shutdown: () => handlers.session_shutdown({}, ctx) };
}

afterEach(() => {
	for (const key of keys) {
		if (original[key] === undefined) delete process.env[key];
		else process.env[key] = original[key];
	}
});

describe("monitor-sub extension", () => {
	it("exposes pi-sub, the session file, and Pi's launch command to child processes until shutdown", () => {
		delete process.env.PI_SESSION_FILE;
		delete process.env.PI_SUB_COMMAND;
		const session = setup("/tmp/sessions/parent.jsonl");
		session.start();
		expect(process.env.PATH).toBe(`${bin}${delimiter}${original.PATH}`);
		expect(process.env.PI_SESSION_FILE).toBe("/tmp/sessions/parent.jsonl");
		expect(JSON.parse(process.env.PI_SUB_COMMAND!)).toEqual([process.execPath, ...process.execArgv, process.argv[1]]);
		session.shutdown();
		expect(process.env.PATH).toBe(original.PATH);
		expect(process.env.PI_SESSION_FILE).toBeUndefined();
		expect(process.env.PI_SUB_COMMAND).toBeUndefined();
	});

	it.each(["/$bunfs/root/pi", "B:/~BUN/root/pi.exe", "B:\\~BUN\\root\\pi.exe"])("launches a Bun-compiled Pi without its embedded entry %s", (entry) => {
		const script = process.argv[1];
		process.argv[1] = entry;
		const session = setup("/tmp/sessions/parent.jsonl");
		session.start();
		process.argv[1] = script;
		expect(JSON.parse(process.env.PI_SUB_COMMAND!)).toEqual([process.execPath, ...process.execArgv]);
		session.shutdown();
	});

	it("marks only the first child input, including piped tasks, and keeps its images", () => {
		process.env.PI_SUB_MODE = "fresh";
		process.env.PI_SUB_PARENT_BYTES = "123";
		const pi = { on: vi.fn() };
		piTinyMonitorSub(pi as never);
		const { input } = Object.fromEntries(pi.on.mock.calls);
		const ctx = { sessionManager: { getHeader: () => ({}), getSessionFile: () => undefined } };
		const event = { text: "review", images: [{ type: "image", data: "test" }] };
		expect(input(event, ctx)).toEqual({ action: "transform", text: expect.stringContaining("<parent_task>\nreview\n</parent_task>"), images: event.images });
		expect(input(event, ctx)).toBeUndefined();
		expect(process.env.PI_SUB_MODE).toBeUndefined();
		expect(process.env.PI_SUB_PARENT_BYTES).toBeUndefined();
	});

	it("follows a replacement session", () => {
		const first = setup("/tmp/sessions/first.jsonl");
		first.start();
		first.shutdown();
		const second = setup("/tmp/sessions/second.jsonl");
		second.start();
		expect(process.env.PI_SESSION_FILE).toBe("/tmp/sessions/second.jsonl");
		expect(process.env.PATH?.split(delimiter).filter((entry) => entry === bin)).toHaveLength(1);
	});

	it("does not accumulate bin directories in nested sessions", () => {
		const inherited = ["other", bin, bin].join(delimiter);
		process.env.PATH = inherited;
		const child = setup("/tmp/sessions/child.jsonl");
		child.start();
		expect(process.env.PATH).toBe([bin, "other"].join(delimiter));
		child.shutdown();
		expect(process.env.PATH).toBe(inherited);
	});

	it("keeps children ephemeral when the session is not saved", () => {
		process.env.PI_SESSION_FILE = "/tmp/sessions/outer.jsonl";
		const session = setup(undefined);
		session.start();
		expect(process.env.PI_SESSION_FILE).toBeUndefined();
		expect(JSON.parse(process.env.PI_SUB_COMMAND!).at(-1)).toBe("--no-session");
		session.shutdown();
		expect(process.env.PI_SESSION_FILE).toBe("/tmp/sessions/outer.jsonl");
	});

	it.skipIf(process.platform === "win32")("lets a child shell find pi-sub", () => {
		const session = setup("/tmp/sessions/parent.jsonl");
		session.start();
		const output = execFileSync("sh", ["-c", "command -v pi-sub; printf %s \"$PI_SESSION_FILE\""], { encoding: "utf8" });
		expect(output).toBe(`${bin}/pi-sub\n/tmp/sessions/parent.jsonl`);
	});
});
