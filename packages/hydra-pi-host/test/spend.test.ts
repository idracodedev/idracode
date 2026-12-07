import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { billedCost, SavedSpend, startOfToday, subagentCost, withBackground } from "../src/spend.js";

const reply = (cost: number, provider = "anthropic", timestamp = Date.now()) => ({
	type: "message",
	message: { role: "assistant", provider, timestamp, usage: { cost: { total: cost } } },
});

/** A `subagent` tool result as pi-subagents leaves it in the parent session. */
const children = (results: unknown[], completions?: unknown[][], timestamp = Date.now()) => ({
	type: "message",
	message: {
		role: "toolResult",
		toolName: "subagent",
		timestamp,
		details: { mode: "parallel", results, ...(completions ? { completions: completions.map((r) => ({ results: r })) } : {}) },
	},
});

describe("spend", () => {
	it("sums billed replies, leaving out subscriptions and earlier days", () => {
		const yesterday = startOfToday() - 1000;
		const entries = [reply(0.5), reply(0.25, "openai-codex"), reply(1, "anthropic", yesterday), { type: "message", message: { role: "user" } }];
		expect(billedCost(entries, new Set(["openai-codex"]))).toBe(1.5);
		expect(billedCost(entries, new Set(["openai-codex"]), startOfToday())).toBe(0.5);
	});

	it("adds today's saved sessions to the open ones, without counting an open one twice", async () => {
		const root = mkdtempSync(join(tmpdir(), "hydra-spend-"));
		const dir = join(root, "--project--");
		mkdirSync(dir);
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(join(dir, "a.jsonl"), line({ type: "session" }) + line(reply(1)) + line(reply(9, "anthropic", startOfToday() - 1)));
		writeFileSync(join(dir, "open.jsonl"), line(reply(100)));
		writeFileSync(join(dir, "old.jsonl"), line(reply(100)));
		const old = new Date(startOfToday() - 60_000);
		utimesSync(join(dir, "old.jsonl"), old, old);

		const spend = new SavedSpend(root);
		const open = [{ file: join(dir, "open.jsonl"), cwd: "/p", entries: [reply(0.5)] }];
		expect(await spend.today(open, new Set())).toBe(1.5);
		writeFileSync(join(dir, "a.jsonl"), line(reply(1)) + line(reply(2)));
		expect(await spend.today(open, new Set())).toBe(3.5);
	});

	it("counts what subagents cost once each, leaving out subscriptions", () => {
		const entries = [
			reply(1),
			children([
				{ agent: "scout", runId: "a", model: "anthropic/claude-haiku-5-5", usage: { cost: 0.25 } },
				{ agent: "worker", sessionFile: "/tmp/w.jsonl", model: "openai-codex/gpt-6", usage: { cost: { total: 5 } } },
			]),
			// A background run, waited on later: its result comes back again.
			children([], [[{ agent: "scout", runId: "a", usage: { cost: 0.25 } }, { agent: "late", runId: "b", usage: { cost: { total: 0.5 } } }]]),
			children([{ agent: "old", runId: "c", usage: { cost: 9 } }], undefined, startOfToday() - 1),
			{ type: "message", message: { role: "toolResult", toolName: "read", details: { results: [{ usage: { cost: 7 } }] } } },
		];
		const subs = new Set(["openai-codex"]);
		expect(subagentCost(entries, subs)).toBe(9.75);
		expect(subagentCost(entries, subs, startOfToday())).toBe(0.75);
		expect(billedCost(entries, subs, startOfToday())).toBe(1.75);
		expect(subagentCost(entries, new Set())).toBe(14.75);
	});

	it("counts background runs nobody waited for, once each", () => {
		const now = Date.now();
		const entries = [
			reply(1),
			// Waited for: its result is already here, by run id.
			{ type: "message", message: { role: "toolResult", toolName: "subagent", timestamp: now, details: { mode: "single", results: [], completions: [{ runId: "waited", results: [{ runId: "x", usage: { cost: 2 } }] }] } } },
			// Ran in the foreground with a known session file.
			children([{ sessionFile: "/tmp/fg.jsonl", usage: { cost: 0.5 } }]),
		];
		const withRuns = withBackground(entries, [
			{ asyncRunId: "waited", cost: 2, at: now },
			{ asyncRunId: "other", sessionFile: "/tmp/fg.jsonl", cost: 0.5, at: now },
			{ asyncRunId: "never", sessionFile: "/tmp/n.jsonl", model: "anthropic/claude-haiku-5-5", cost: 0.3, at: now },
			{ asyncRunId: "sub", model: "openai-codex/gpt-6", cost: 4, at: now },
			{ asyncRunId: "old", cost: 8, at: startOfToday() - 1 },
		]);
		const subs = new Set(["openai-codex"]);
		expect(subagentCost(withRuns, subs)).toBeCloseTo(10.8);
		expect(subagentCost(withRuns, subs, startOfToday())).toBeCloseTo(2.8);
		expect(subagentCost(withRuns, new Set(), startOfToday())).toBeCloseTo(6.8);
		expect(withBackground(entries, [])).toEqual(entries);
	});

	it("reads subagent results from saved sessions", async () => {
		const root = mkdtempSync(join(tmpdir(), "hydra-spend-"));
		mkdirSync(join(root, "--p--"));
		writeFileSync(join(root, "--p--", "s.jsonl"), JSON.stringify(children([{ runId: "x", usage: { cost: 0.4 } }])) + "\n");
		expect(await new SavedSpend(root).today([], new Set())).toBe(0.4);
	});

	it("totals spend per project, today and in all", async () => {
		const root = mkdtempSync(join(tmpdir(), "hydra-spend-"));
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		mkdirSync(join(root, "--p--"));
		mkdirSync(join(root, "--wt--"));
		mkdirSync(join(root, "--q--"));
		const yesterday = startOfToday() - 1;
		writeFileSync(join(root, "--p--", "a.jsonl"), line({ type: "session", cwd: "/p" }) + line(reply(1)) + line(reply(2, "anthropic", yesterday)));
		// Older than today: still counted in the total.
		writeFileSync(join(root, "--p--", "b.jsonl"), line({ type: "session", cwd: "/p" }) + line(reply(4, "openai-codex", yesterday)));
		const old = new Date(yesterday);
		utimesSync(join(root, "--p--", "b.jsonl"), old, old);
		writeFileSync(join(root, "--wt--", "c.jsonl"), line({ type: "session", cwd: "/wt/sub" }) + line(children([{ runId: "r", usage: { cost: 0.5 } }])));
		writeFileSync(join(root, "--q--", "open.jsonl"), line({ type: "session", cwd: "/q" }) + line(reply(100)));
		const open = [{ file: join(root, "--q--", "open.jsonl"), cwd: "/q", entries: [reply(0.25)] }];

		const spend = await new SavedSpend(root).byFolder(open, new Set(["openai-codex"]), (cwd) => (cwd.startsWith("/wt") ? "/p" : cwd));
		expect(spend.get("/p")).toEqual({ today: 1.5, total: 3.5, listToday: 1.5, listTotal: 7.5 });
		expect(spend.get("/q")).toEqual({ today: 0.25, total: 0.25, listToday: 0.25, listTotal: 0.25 });
	});
});
