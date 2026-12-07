/**
 * Background subagent runs, read from the files pi-subagents keeps for them.
 *
 * pi-subagents writes each background run to `<temp root>/async-subagent-runs/<id>/status.json`,
 * naming the session that started it and, per step, the child's own session file.
 * The workbench lists a session's runs from here and shows a child's transcript
 * from its session file, so nothing depends on the extension's live widget text.
 */
import { randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { SubagentRun, SubagentState, SubagentStep } from "./protocol.js";
import type { ChildCharge } from "./spend.js";

/** pi-subagents' override for where it keeps its files. */
const TEMP_ROOT_ENV = "PI_SUBAGENTS_TEMP_ROOT";
const RUNS_DIR = "async-subagent-runs";
const RUN_ID = /^[\w-]{1,128}$/;

export interface ActiveSubagentRun {
	id: string;
	dir: string;
	sessionFile: string;
}

/** Ask pi-subagents to stop the exact run; its RPC validates ownership and controls the runner. */
export function requestSubagentStop(events: EventBus, run: ActiveSubagentRun): Promise<boolean> {
	const requestId = `hydra-budget-${randomUUID()}`;
	return new Promise((resolve) => {
		const finish = (accepted: boolean) => {
			clearTimeout(timer);
			unsubscribe();
			resolve(accepted);
		};
		const unsubscribe = events.on(`subagents:rpc:v1:reply:${requestId}`, (raw) => {
			const reply = raw as { version?: number; requestId?: string; method?: string; success?: boolean; data?: { runId?: string } } | undefined;
			finish(reply?.version === 1 && reply.requestId === requestId && reply.method === "stop" && reply.success === true && reply.data?.runId === run.id);
		});
		const timer = setTimeout(() => finish(false), 750);
		timer.unref();
		events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "stop", params: { runId: run.id, dir: run.dir } });
	});
}

/** Where run folders may be: the override, or each `pi-subagents-<scope>` in the temp folder. */
export async function runRoots(env: NodeJS.ProcessEnv = process.env, temp: string = tmpdir()): Promise<string[]> {
	const configured = env[TEMP_ROOT_ENV]?.trim();
	if (configured) return [join(configured, RUNS_DIR)];
	let names: string[];
	try {
		names = await readdir(temp);
	} catch {
		return [];
	}
	return names.filter((name) => name.startsWith("pi-subagents-")).map((name) => join(temp, name, RUNS_DIR));
}

interface StatusFile {
	runId?: string;
	sessionId?: string;
	mode?: string;
	state?: string;
	startedAt?: number;
	lastUpdate?: number;
	endedAt?: number;
	currentStep?: number;
	steps?: {
		agent?: string;
		sessionName?: string;
		status?: string;
		model?: string;
		thinking?: string;
		sessionFile?: string;
		startedAt?: number;
		lastActivityAt?: number;
		endedAt?: number;
		toolCount?: number;
		turnCount?: number;
		tokens?: { total?: number };
		/** Set once the step finished. */
		totalCost?: { costUsd?: number };
		error?: string;
	}[];
}

export function toState(value: string | undefined): SubagentState {
	switch (value) {
		case "queued":
		case "pending":
			return "queued";
		case "running":
		case "starting":
			return "running";
		case "complete":
		case "completed":
		case "done":
		case "succeeded":
			return "done";
		case "paused":
		case "waiting":
			return "paused";
		case "stopped":
		case "cancelled":
		case "canceled":
		case "aborted":
		case "interrupted":
			return "stopped";
		default:
			return value ? "failed" : "queued";
	}
}

/**
 * A run as the workbench shows it, without the child session paths.
 * `liveCost` is what a step without a final cost has spent so far.
 */
export function toRun(id: string, status: StatusFile, liveCost: (index: number) => number | undefined = () => undefined): SubagentRun {
	const steps: SubagentStep[] = (status.steps ?? []).map((step, index) => ({
		index,
		agent: step.agent ?? "subagent",
		...(step.sessionName ? { name: step.sessionName } : {}),
		state: toState(step.status),
		...(step.model ? { model: step.model } : {}),
		...(step.thinking ? { thinking: step.thinking } : {}),
		...(step.startedAt ? { startedAt: step.startedAt } : {}),
		...(step.endedAt ?? step.lastActivityAt ? { updatedAt: step.endedAt ?? step.lastActivityAt } : {}),
		...(step.toolCount !== undefined ? { toolCount: step.toolCount } : {}),
		...(typeof step.tokens?.total === "number" && step.tokens.total > 0 ? { tokens: step.tokens.total } : {}),
		...costOf(typeof step.totalCost?.costUsd === "number" ? step.totalCost.costUsd : liveCost(index)),
		...(step.error ? { error: step.error } : {}),
		hasTranscript: Boolean(step.sessionFile),
	}));
	return {
		id,
		mode: status.mode ?? "single",
		state: toState(status.state),
		startedAt: status.startedAt ?? 0,
		updatedAt: status.endedAt ?? status.lastUpdate ?? status.startedAt ?? 0,
		steps,
	};
}

function costOf(cost: number | undefined): { cost?: number } {
	return cost !== undefined && Number.isFinite(cost) && cost >= 0 ? { cost } : {};
}

/**
 * Reads run folders and remembers each status file by its modification time,
 * so the frequent refreshes while runs work only reread what changed.
 */
export class SubagentRuns {
	private readonly cache = new Map<string, { mtimeMs: number; status: StatusFile | undefined }>();
	private readonly costs = new Map<string, { mtimeMs: number; size: number; cost: number }>();

	constructor(private readonly roots: () => Promise<string[]> = () => runRoots()) {}

	/** The background runs `sessionFile` started, oldest first. */
	async list(sessionFile: string): Promise<SubagentRun[]> {
		const runs: SubagentRun[] = [];
		for (const { id, status } of await this.scan(sessionFile)) runs.push(toRun(id, status, await this.liveCosts(status)));
		return runs.sort((a, b) => a.startedAt - b.startedAt);
	}

	/**
	 * What each step of `sessionFile`'s background runs cost, for totals and
	 * spending limits: runs the agent never waited for leave no result in its
	 * session, so their cost is only here.
	 */
	async charges(sessionFile: string): Promise<ChildCharge[]> {
		const charges: ChildCharge[] = [];
		for (const { id, status } of await this.scan(sessionFile)) charges.push(...(await this.runCharges(id, status)));
		return charges;
	}

	/**
	 * What every run's steps cost, grouped by the session file that started the
	 * run: one walk of the run folders for all parents at once, so many
	 * sessions' charges cost one scan, not one each.
	 */
	async chargesBySession(ownsSession: (file: string) => boolean): Promise<Map<string, ChildCharge[]>> {
		const charges = new Map<string, ChildCharge[]>();
		for (const { id, status } of await this.scan()) {
			if (!status.sessionId || !ownsSession(status.sessionId)) continue;
			const run = await this.runCharges(id, status);
			if (!run.length) continue;
			const own = charges.get(status.sessionId) ?? [];
			own.push(...run);
			charges.set(status.sessionId, own);
		}
		return charges;
	}

	/** The charges of one run's steps: its final costs, or what its session files show so far. */
	private async runCharges(id: string, status: StatusFile): Promise<ChildCharge[]> {
		const charges: ChildCharge[] = [];
		const live = await this.liveCosts(status);
		(status.steps ?? []).forEach((step, index) => {
			const cost = typeof step.totalCost?.costUsd === "number" ? step.totalCost.costUsd : live(index);
			if (!(cost !== undefined && cost > 0)) return;
			charges.push({
				asyncRunId: id,
				...(step.sessionFile ? { sessionFile: step.sessionFile } : {}),
				...(step.model ? { model: step.model } : {}),
				cost,
				at: step.endedAt ?? step.lastActivityAt ?? step.startedAt ?? status.lastUpdate ?? status.startedAt ?? 0,
			});
		});
		return charges;
	}

	/** Only runs that can still spend in the given open sessions. */
	async activeRuns(sessionFiles: ReadonlySet<string>): Promise<ActiveSubagentRun[]> {
		const runs: ActiveSubagentRun[] = [];
		for (const { id, dir, status } of await this.scan(sessionFiles)) {
			const state = toState(status.state);
			if (status.sessionId && status.state && (state === "running" || state === "queued")) runs.push({ id, dir, sessionFile: status.sessionId });
		}
		return runs;
	}

	private async scan(sessionFiles?: string | ReadonlySet<string>): Promise<{ id: string; dir: string; status: StatusFile }[]> {
		const found: { id: string; dir: string; status: StatusFile }[] = [];
		const seen = new Set<string>();
		for (const root of await this.roots()) {
			let ids: string[];
			try {
				ids = await readdir(root);
			} catch {
				continue;
			}
			for (const id of ids) {
				if (!RUN_ID.test(id)) continue;
				const dir = join(root, id);
				const path = join(dir, "status.json");
				seen.add(path);
				const status = await this.read(path);
				const owner = status?.sessionId;
				if (status && owner && (!sessionFiles || (typeof sessionFiles === "string" ? owner === sessionFiles : sessionFiles.has(owner)))) {
					found.push({ id, dir, status });
				}
			}
		}
		for (const path of this.cache.keys()) {
			if (!seen.has(path)) this.cache.delete(path);
		}
		return found;
	}

	/** Steps without a final cost yet: what their session files show they spent so far. */
	private async liveCosts(status: StatusFile): Promise<(index: number) => number | undefined> {
		const costs = new Map<number, number>();
		const steps = status.steps ?? [];
		for (let index = 0; index < steps.length; index++) {
			const step = steps[index];
			if (typeof step.totalCost?.costUsd === "number" || !step.sessionFile?.endsWith(".jsonl")) continue;
			const cost = await this.sessionCost(step.sessionFile);
			if (cost !== undefined) costs.set(index, cost);
		}
		return (index) => costs.get(index);
	}

	/** The summed list-price cost of a session file's model replies, reread only when the file changed. */
	private async sessionCost(file: string): Promise<number | undefined> {
		let info: { mtimeMs: number; size: number };
		try {
			info = await stat(file);
		} catch {
			return undefined;
		}
		const cached = this.costs.get(file);
		if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.cost;
		let cost = 0;
		for (const message of await sessionMessages(file)) {
			const m = message as { role?: string; usage?: { cost?: { total?: number } } };
			if (m.role === "assistant") cost += m.usage?.cost?.total ?? 0;
		}
		this.costs.set(file, { mtimeMs: info.mtimeMs, size: info.size, cost });
		if (this.costs.size > 200) this.costs.delete(this.costs.keys().next().value!);
		return cost;
	}

	/** The session file of one step of a run `sessionFile` started. */
	async childSession(sessionFile: string, runId: string, step: number): Promise<string | undefined> {
		if (!RUN_ID.test(runId)) return undefined;
		for (const root of await this.roots()) {
			const status = await this.read(join(root, runId, "status.json"));
			if (status?.sessionId !== sessionFile) continue;
			const child = status.steps?.[step]?.sessionFile;
			if (child?.endsWith(".jsonl")) return child;
		}
		return undefined;
	}

	private async read(path: string): Promise<StatusFile | undefined> {
		let mtimeMs: number;
		try {
			mtimeMs = (await stat(path)).mtimeMs;
		} catch {
			return undefined;
		}
		const cached = this.cache.get(path);
		if (cached?.mtimeMs === mtimeMs) return cached.status;
		let status: StatusFile | undefined;
		try {
			status = JSON.parse(await readFile(path, "utf8")) as StatusFile;
		} catch {
			// Being rewritten; the next refresh reads it.
			return cached?.status;
		}
		this.cache.set(path, { mtimeMs, status });
		return status;
	}
}

/** The messages of a pi session file, in the form `toHistory` reads. Lines being written are skipped. */
export async function sessionMessages(sessionFile: string): Promise<unknown[]> {
	const messages: unknown[] = [];
	let text: string;
	try {
		text = await readFile(sessionFile, "utf8");
	} catch {
		return messages;
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: { type?: string; message?: unknown; tokensBefore?: number };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "message" && entry.message) messages.push(entry.message);
		else if (entry.type === "compaction") messages.push({ role: "compactionSummary", tokensBefore: entry.tokensBefore ?? 0 });
	}
	return messages;
}
