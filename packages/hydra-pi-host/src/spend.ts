import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * What agents spend, in US dollars at the models' list prices, for spending
 * limits. Models used through a subscription login are left out: nothing is
 * billed per token there.
 */

interface CostEntry {
	type?: string;
	message?: {
		role?: string;
		provider?: string;
		timestamp?: number;
		usage?: { cost?: { total?: number } };
		details?: SubagentDetails;
	};
}

/** A subagent's result as pi-subagents records it; `model` is usually `provider/id`. */
interface ChildResult {
	runId?: string;
	sessionFile?: string;
	model?: string;
	usage?: { cost?: number | { total?: number } };
	/** Only on charges from `withBackground`: the background run the step belongs to. */
	asyncRunId?: string;
}

/** The details of a `subagent` (or wait) tool result. `completions` are the background runs a wait covered. */
interface SubagentDetails {
	mode?: unknown;
	results?: unknown;
	completions?: { runId?: string; results?: ChildResult[] }[];
}

/** One step of a background run, as its status file tells it: what it has cost so far. */
export interface ChildCharge {
	asyncRunId: string;
	sessionFile?: string;
	/** `provider/id`. */
	model?: string;
	cost: number;
	/** When it last spent, in ms. */
	at: number;
}

/**
 * A session's entries plus what its background runs cost, so a run the
 * agent never waited for counts too. A child whose result the session
 * already has is not counted twice.
 */
export function withBackground(entries: readonly unknown[], charges: readonly ChildCharge[]): unknown[] {
	if (!charges.length) return [...entries];
	return [
		...entries,
		...charges.map((c): CostEntry => ({
			type: "message",
			message: {
				role: "toolResult",
				timestamp: c.at,
				details: {
					mode: "background",
					results: [{ asyncRunId: c.asyncRunId, sessionFile: c.sessionFile, model: c.model, usage: { cost: c.cost } }],
				},
			},
		})),
	];
}

/**
 * The billed cost of a session's model replies and of the subagents it ran,
 * optionally only since `since` (ms).
 */
export function billedCost(entries: readonly unknown[], subscriptions: ReadonlySet<string>, since = 0): number {
	let total = 0;
	for (const entry of entries as CostEntry[]) {
		const m = entry.message;
		if (entry.type !== "message" || m?.role !== "assistant") continue;
		if (m.provider && subscriptions.has(m.provider)) continue;
		if ((m.timestamp ?? 0) < since) continue;
		total += m.usage?.cost?.total ?? 0;
	}
	return total + subagentCost(entries, subscriptions, since);
}

/**
 * What a session's subagents cost, from the results pi-subagents left in it
 * (subagents that ran in the foreground, and background ones the agent waited
 * for) and from background charges `withBackground` added. A child counts
 * once, however often its result is repeated.
 */
export function subagentCost(entries: readonly unknown[], subscriptions: ReadonlySet<string>, since = 0): number {
	let total = 0;
	// A child is known by its run id, its session file, or (for background charges) the run a wait already covered.
	const seen = new Set<string>();
	const add = (result: ChildResult) => {
		const keys = [result.runId && `run:${result.runId}`, result.sessionFile && `session:${result.sessionFile}`].filter((k): k is string => !!k);
		if (keys.some((k) => seen.has(k)) || (result.asyncRunId && seen.has(`async:${result.asyncRunId}`))) return;
		for (const k of keys) seen.add(k);
		const raw = result.usage?.cost;
		const cost = typeof raw === "number" ? raw : (raw?.total ?? 0);
		if (!(cost > 0)) return;
		const provider = result.model?.includes("/") ? result.model.slice(0, result.model.indexOf("/")) : undefined;
		if (provider && subscriptions.has(provider)) return;
		total += cost;
	};
	for (const entry of entries as CostEntry[]) {
		const m = entry.message;
		if (entry.type !== "message" || m?.role !== "toolResult") continue;
		const details = m.details;
		if (!details || typeof details.mode !== "string" || !Array.isArray(details.results)) continue;
		// Counted or not, a waited-for run is accounted for by its result.
		for (const completion of details.completions ?? []) if (completion?.runId) seen.add(`async:${completion.runId}`);
		if ((m.timestamp ?? 0) < since) continue;
		for (const result of details.results as ChildResult[]) add(result ?? {});
		for (const completion of details.completions ?? []) for (const result of completion?.results ?? []) add(result ?? {});
	}
	return total;
}

/** Local midnight today, in ms. */
export function startOfToday(now = new Date()): number {
	return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** A session's spend: billed, at list prices, today and in all. */
export interface Spend {
	/** Billed, leaving out subscription use. */
	today: number;
	total: number;
	/** At list prices, subscription use included. */
	listToday: number;
	listTotal: number;
}

const NO_SPEND: Spend = { today: 0, total: 0, listToday: 0, listTotal: 0 };

function spendOf(entries: readonly unknown[], subscriptions: ReadonlySet<string>, day: number): Spend {
	const none = new Set<string>();
	return {
		today: billedCost(entries, subscriptions, day),
		total: billedCost(entries, subscriptions),
		listToday: billedCost(entries, none, day),
		listTotal: billedCost(entries, none),
	};
}

function add(a: Spend, b: Spend): Spend {
	return { today: a.today + b.today, total: a.total + b.total, listToday: a.listToday + b.listToday, listTotal: a.listTotal + b.listTotal };
}

/** A session this host runs: counted from memory, since its file may lag behind (or not exist). */
export interface OpenSpend {
	file?: string;
	cwd: string;
	entries: readonly unknown[];
}

/**
 * Spend across pi's saved sessions, so agents run from the terminal count
 * too, along with what closed sessions' unawaited background runs cost. Each
 * file is read once and again only when it changes, keeping just what costs
 * need.
 */
export class SavedSpend {
	private readonly files = new Map<string, { mtimeMs: number; size: number; cwd?: string; entries: CostEntry[] }>();

	constructor(private readonly sessionsDir: string) {}

	/** Everything billed today, subagents included, and closed sessions' unawaited background runs too. */
	async today(open: readonly OpenSpend[], subscriptions: ReadonlySet<string>, background: ReadonlyMap<string, readonly ChildCharge[]> = new Map()): Promise<number> {
		const day = startOfToday();
		let total = 0;
		for (const s of open) total += billedCost(s.entries, subscriptions, day);
		for (const f of await this.read(open, day, background)) total += billedCost(f.entries, subscriptions, day);
		return total;
	}

	/**
	 * Spend per folder sessions ran in; `group` maps a folder to the key it counts under (its project).
	 * `background` holds what closed parents' unawaited runs cost, by their session file.
	 */
	async byFolder(open: readonly OpenSpend[], subscriptions: ReadonlySet<string>, group: (cwd: string) => string = (c) => c, background: ReadonlyMap<string, readonly ChildCharge[]> = new Map()): Promise<Map<string, Spend>> {
		const day = startOfToday();
		const spend = new Map<string, Spend>();
		const count = (cwd: string | undefined, entries: readonly unknown[]) => {
			if (!cwd) return;
			const key = group(cwd);
			spend.set(key, add(spend.get(key) ?? NO_SPEND, spendOf(entries, subscriptions, day)));
		};
		for (const s of open) count(s.cwd, s.entries);
		for (const f of await this.read(open, 0, background)) count(f.cwd, f.entries);
		return spend;
	}

	/** The closed saved sessions that changed or whose children charged since `since`. */
	private async read(open: readonly OpenSpend[], since: number, background: ReadonlyMap<string, readonly ChildCharge[]>): Promise<{ cwd?: string; entries: readonly unknown[] }[]> {
		const skip = new Set(open.map((s) => s.file).filter((f): f is string => !!f));
		const found: { cwd?: string; entries: readonly unknown[] }[] = [];
		const saved = new Set<string>();
		const dirs = await readdir(this.sessionsDir, { withFileTypes: true }).catch(() => []);
		for (const dir of dirs) {
			if (!dir.isDirectory()) continue;
			const path = join(this.sessionsDir, dir.name);
			for (const name of await readdir(path).catch(() => [] as string[])) {
				if (!name.endsWith(".jsonl")) continue;
				const file = join(path, name);
				saved.add(file);
				if (skip.has(file)) continue;
				const info = await stat(file).catch(() => undefined);
				const charges = background.get(file);
				// A child can spend today even if the parent file hasn't changed today.
				// Read that parent too so any saved wait result can deduplicate the charge.
				if (!info?.isFile() || (info.mtimeMs < since && !charges?.some((charge) => charge.at >= since))) continue;
				let cached = this.files.get(file);
				if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
					cached = { mtimeMs: info.mtimeMs, size: info.size, ...(await readCostEntries(file)) };
					this.files.set(file, cached);
				}
				found.push(charges?.length ? { cwd: cached.cwd, entries: withBackground(cached.entries, charges) } : cached);
			}
		}
		for (const file of this.files.keys()) if (!saved.has(file)) this.files.delete(file);
		return found;
	}
}

/**
 * A session file's folder (from its header) and its model replies and
 * subagent results, cut down to what costs need. Other lines are skipped
 * unparsed.
 */
async function readCostEntries(file: string): Promise<{ cwd?: string; entries: CostEntry[] }> {
	const entries: CostEntry[] = [];
	let cwd: string | undefined;
	let first = true;
	const handle = await open(file, "r").catch(() => undefined);
	if (!handle) return { entries };
	try {
		for await (const line of handle.readLines()) {
			if (first) {
				first = false;
				try {
					const header = JSON.parse(line) as { type?: string; cwd?: unknown };
					if (header.type === "session" && typeof header.cwd === "string" && header.cwd) cwd = header.cwd;
				} catch {
					// not a header
				}
			}
			if (!line.includes('"cost"') || !(line.includes('"assistant"') || line.includes('"toolResult"'))) continue;
			try {
				const entry = slim(JSON.parse(line) as CostEntry);
				if (entry) entries.push(entry);
			} catch {
				// a line being written
			}
		}
	} finally {
		await handle.close();
	}
	return { cwd, entries };
}

/** Only what costs are counted from, so subagents' long outputs aren't kept. */
function slim(entry: CostEntry): CostEntry | undefined {
	const m = entry.message;
	if (entry.type !== "message" || !m) return undefined;
	if (m.role === "assistant") {
		return { type: "message", message: { role: m.role, provider: m.provider, timestamp: m.timestamp, usage: { cost: { total: m.usage?.cost?.total ?? 0 } } } };
	}
	const d = m.details;
	if (m.role !== "toolResult" || !d || typeof d.mode !== "string" || !Array.isArray(d.results)) return undefined;
	const child = (r: ChildResult): ChildResult => ({ runId: r?.runId, sessionFile: r?.sessionFile, model: r?.model, usage: { cost: r?.usage?.cost } });
	return {
		type: "message",
		message: {
			role: m.role,
			timestamp: m.timestamp,
			details: {
				mode: d.mode,
				results: (d.results as ChildResult[]).map(child),
				completions: (Array.isArray(d.completions) ? d.completions : []).map((c) => ({ runId: c?.runId, results: (c?.results ?? []).map(child) })),
			},
		},
	};
}
