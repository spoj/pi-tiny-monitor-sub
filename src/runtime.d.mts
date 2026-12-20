export type Observer = { id: string; done: Promise<{ sessionShutdown?: boolean }>; stop(): Promise<void> };
export type Assignment = { task: string; message: string; team: string; hcSession: string };
export type Agent = { task: string; cwd: string; model?: string; reasoning?: string; session?: string };
export type Outcome = { answer: string; error?: never } | { error: string; answer?: never };
type Launch = Agent & {
	message: string; tools?: string; command: string[]; profile?: string; parent?: string; signal?: AbortSignal;
};
export function inboxLine(line: string): string;
export function send(team: string | undefined, from: string, target: string, message: string): Promise<void>;
export class Team {
	name: string;
	closed: boolean;
	observer?: Observer;
	open(
		observe: (argv: string[], env: NodeJS.ProcessEnv) => Observer,
		onBlocked: (task: string, terminal: string, message: string) => void,
	): Promise<Team>;
	run(launch: Launch): Promise<{ terminal: string; session?: string; cwd: string; result: Promise<Outcome> }>;
	close(reason?: string): Promise<void>;
}
