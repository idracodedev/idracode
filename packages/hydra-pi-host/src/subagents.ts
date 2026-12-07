/**
 * Background subagent runs, read from the files pi-subagents keeps for them.
 *
 * pi-subagents writes each background run to `<temp root>/async-subagent-runs/<id>/status.json`,
 * naming the session that started it and, per step, the child's own session file.
 * The workbench lists a session's runs from here and shows a child's transcript
 * from its session file, so nothing depends on the extension's live widget text.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentRun, SubagentState, SubagentStep } from "./protocol.js";

/** pi-subagents' override for where it keeps its files. */
const TEMP_ROOT_ENV = "PI_SUBAGENTS_TEMP_ROOT";
const RUNS_DIR = "async-subagent-runs";
const RUN_ID = /^[\w-]{1,128}$/;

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
		case "cancelled":
		case "canceled":
		case "aborted":
		case "interrupted":
			return "stopped";
		default:
			return value ? "failed" : "queued";
	}
}

/** A run as the workbench shows it, without the child session paths. */
export function toRun(id: string, status: StatusFile): SubagentRun {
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

/**
 * Reads run folders and remembers each status file by its modification time,
 * so the frequent refreshes while runs work only reread what changed.
 */
export class SubagentRuns {
	private readonly cache = new Map<string, { mtimeMs: number; status: StatusFile | undefined }>();

	constructor(private readonly roots: () => Promise<string[]> = () => runRoots()) {}

	/** The background runs `sessionFile` started, oldest first. */
	async list(sessionFile: string): Promise<SubagentRun[]> {
		const runs: SubagentRun[] = [];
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
				const path = join(root, id, "status.json");
				seen.add(path);
				const status = await this.read(path);
				if (status?.sessionId === sessionFile) runs.push(toRun(id, status));
			}
		}
		for (const path of this.cache.keys()) {
			if (!seen.has(path)) this.cache.delete(path);
		}
		return runs.sort((a, b) => a.startedAt - b.startedAt);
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
