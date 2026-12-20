// The HC parent of the team's terminals. Echo hc send to a read-only observer.
// Raw mode avoids terminal echo, line editing and the canonical line length limit.
import { existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";

const [owner, directory, prefix = ""] = process.argv.slice(2);
process.stdin.setRawMode(true);
createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
	.on("line", (line) => process.stdout.write(prefix + line + "\n"));

// HC outlives a killed Pi (or workflow). Leave the terminal to take down its
// children even if neither shutdown handlers nor the monitor can run.
setInterval(() => {
	if (!existsSync(directory)) process.exit();
	try {
		process.kill(Number(owner), 0);
	} catch (error) {
		if (error.code !== "ESRCH") return;
		rmSync(directory, { recursive: true, force: true });
		process.exit();
	}
}, 1000);
