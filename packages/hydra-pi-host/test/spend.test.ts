import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { billedCost, DailySpend, startOfToday } from "../src/spend.js";

const reply = (cost: number, provider = "anthropic", timestamp = Date.now()) => ({
	type: "message",
	message: { role: "assistant", provider, timestamp, usage: { cost: { total: cost } } },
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
});
