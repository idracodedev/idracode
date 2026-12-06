import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { billedCost, DailySpend, startOfToday, subagentCost } from "../src/spend.js";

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

		const spend = new DailySpend(root);
		const open = [{ file: join(dir, "open.jsonl"), entries: [reply(0.5)] }];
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

	it("reads subagent results from saved sessions", async () => {
		const root = mkdtempSync(join(tmpdir(), "hydra-spend-"));
		mkdirSync(join(root, "--p--"));
		writeFileSync(join(root, "--p--", "s.jsonl"), JSON.stringify(children([{ runId: "x", usage: { cost: 0.4 } }])) + "\n");
		expect(await new DailySpend(root).today([], new Set())).toBe(0.4);
	});
});
