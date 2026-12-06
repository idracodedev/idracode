import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * What agents spend, in US dollars at the models' list prices, for spending
 * limits. Models used through a subscription login are left out: nothing is
 * billed per token there.
 */

interface CostEntry {
	type?: string;
	message?: { role?: string; provider?: string; timestamp?: number; usage?: { cost?: { total?: number } } };
}

/** The billed cost of a session's model replies, optionally only those since `since` (ms). */
export function billedCost(entries: readonly unknown[], subscriptions: ReadonlySet<string>, since = 0): number {
	let total = 0;
	for (const entry of entries as CostEntry[]) {
		const m = entry.message;
		if (entry.type !== "message" || m?.role !== "assistant") continue;
		if (m.provider && subscriptions.has(m.provider)) continue;
		if ((m.timestamp ?? 0) < since) continue;
		total += m.usage?.cost?.total ?? 0;
	}
	return total;
}

/** Local midnight today, in ms. */
export function startOfToday(now = new Date()): number {
	return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/**
 * Today's spend across pi's saved sessions, so agents run from the terminal
 * count too. Files are read again only when they change.
 */
export class DailySpend {
	private readonly files = new Map<string, { mtimeMs: number; size: number; day: number; entries: CostEntry[] }>();

	constructor(private readonly sessionsDir: string) {}

	/**
	 * `open`: sessions this host runs, counted from memory (their files may
	 * lag behind, and in-memory sessions have none).
	 */
	async today(open: readonly { file?: string; entries: readonly unknown[] }[], subscriptions: ReadonlySet<string>): Promise<number> {
		const day = startOfToday();
		const skip = new Set(open.map((s) => s.file).filter((f): f is string => !!f));
		let total = 0;
		for (const s of open) total += billedCost(s.entries, subscriptions, day);
		const dirs = await readdir(this.sessionsDir, { withFileTypes: true }).catch(() => []);
		const seen = new Set<string>();
		for (const dir of dirs) {
			if (!dir.isDirectory()) continue;
			const path = join(this.sessionsDir, dir.name);
			for (const name of await readdir(path).catch(() => [] as string[])) {
				if (!name.endsWith(".jsonl")) continue;
				const file = join(path, name);
				if (skip.has(file)) continue;
				const info = await stat(file).catch(() => undefined);
				if (!info || info.mtimeMs < day) continue;
				seen.add(file);
				let cached = this.files.get(file);
				if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size || cached.day !== day) {
					cached = { mtimeMs: info.mtimeMs, size: info.size, day, entries: await readCostEntries(file, day) };
					this.files.set(file, cached);
				}
				total += billedCost(cached.entries, subscriptions, day);
			}
		}
		for (const file of this.files.keys()) if (!seen.has(file)) this.files.delete(file);
		return total;
	}
}

/** The assistant entries of a session file from `since` on; other lines are skipped unparsed. */
async function readCostEntries(file: string, since: number): Promise<CostEntry[]> {
	const entries: CostEntry[] = [];
	const handle = await open(file, "r").catch(() => undefined);
	if (!handle) return entries;
	try {
		for await (const line of handle.readLines()) {
			if (!line.includes('"assistant"') || !line.includes('"cost"')) continue;
			try {
				const entry = JSON.parse(line) as CostEntry;
				if ((entry.message?.timestamp ?? 0) >= since) entries.push(entry);
			} catch {
				// a line being written
			}
		}
	} finally {
		await handle.close();
	}
	return entries;
}
