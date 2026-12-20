// The HC parent of the team's terminals. Echo hc send to a read-only observer.
// Raw mode avoids terminal echo, line editing and the canonical line length limit.
import { existsSync, rmSync } from "node:fs";

const [owner, directory] = process.argv.slice(2);
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text) => process.stdout.write(text.replace(/\r/g, "\n")));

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
