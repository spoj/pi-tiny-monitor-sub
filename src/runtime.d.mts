export type Assignment = { task: string; message: string; team: string; hcSession: string };
export type Agent = { task: string; cwd: string; model?: string; reasoning?: string; session?: string };
export type Outcome = { answer: string; error?: never } | { error: string; answer?: never };
type Launch = Agent & {
	message: string; tools?: string; command: string[]; profile?: string; parent?: string; signal?: AbortSignal;
};
export class Team {
	constructor(notify: (text: string) => void);
	readonly size: number;
	run(launch: Launch): Promise<{ terminal: string; session?: string; cwd: string; result: Promise<Outcome | undefined> }>;
	send(target: string, message: string, self?: Assignment): Promise<void>;
	stop(target?: string): Promise<void>;
}
