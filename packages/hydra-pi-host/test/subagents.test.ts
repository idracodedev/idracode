import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toHistory } from "../src/host.js";
import { runRoots, SubagentRuns, sessionMessages, toRun } from "../src/subagents.js";

function fixture() {
	const temp = mkdtempSync(join(tmpdir(), "subagents-"));
	const root = join(temp, "pi-subagents-uid-501", "async-subagent-runs");
	const child = join(temp, "child.jsonl");
	writeFileSync(child, [
		JSON.stringify({ type: "session", id: "c" }),
		JSON.stringify({ type: "message", message: { role: "user", content: "Write hello.txt" } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Writing it." }, { type: "toolCall", id: "t1", name: "write", arguments: { path: "hello.txt" } }] } }),
		JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "t1", isError: false, content: [] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { cost: { total: 0.02 } } } }),
		'{"type":"message","mess', // still being written
	].join("\n"));
	const run = (id: string, sessionId: string, state: string, startedAt: number) => {
		mkdirSync(join(root, id), { recursive: true });
		writeFileSync(join(root, id, "status.json"), JSON.stringify({
			runId: id, sessionId, mode: "single", state, startedAt, lastUpdate: startedAt + 5,
			steps: [{ agent: "worker", status: state, model: "openai-codex/gpt-5.6-luna", sessionFile: child, toolCount: 1 }],
		}));
	};
	run("b-run", "/s/parent.jsonl", "running", 20);
	run("a-run", "/s/parent.jsonl", "complete", 10);
	run("other", "/s/someone-else.jsonl", "running", 5);
	mkdirSync(join(root, "no-status"));
	return { temp, root };
}

describe("subagent runs", () => {
	it("finds run folders under the temp folder or the override", async () => {
		const { temp, root } = fixture();
		expect(await runRoots({}, temp)).toEqual([root]);
		expect(await runRoots({ PI_SUBAGENTS_TEMP_ROOT: "/x" }, temp)).toEqual(["/x/async-subagent-runs"]);
	});

	it("lists only the session's runs, oldest first, without child paths", async () => {
		const { root } = fixture();
		const runs = await new SubagentRuns(async () => [root]).list("/s/parent.jsonl");
		expect(runs.map((r) => [r.id, r.state])).toEqual([["a-run", "done"], ["b-run", "running"]]);
		expect(runs[0].steps[0]).toMatchObject({ index: 0, agent: "worker", state: "done", hasTranscript: true, toolCount: 1 });
		expect(JSON.stringify(runs)).not.toContain("child.jsonl");
	});

	it("reads a child's transcript only for the session that started it", async () => {
		const { root } = fixture();
		const runs = new SubagentRuns(async () => [root]);
		expect(await runs.childSession("/s/someone-else.jsonl", "a-run", 0)).toBeUndefined();
		expect(await runs.childSession("/s/parent.jsonl", "../a-run", 0)).toBeUndefined();
		const child = await runs.childSession("/s/parent.jsonl", "a-run", 0);
		expect(toHistory(await sessionMessages(child!))).toEqual([
			{ kind: "user", text: "Write hello.txt" },
			{ kind: "assistant", text: "Writing it." },
			{ kind: "tool", toolCallId: "t1", toolName: "write", args: { path: "hello.txt" }, isError: false },
			{ kind: "assistant", text: "Done." },
		]);
	});

	it("reads a finished step's tokens and cost", () => {
		const run = toRun("r", { runId: "r", state: "complete", steps: [{ agent: "a", status: "complete", tokens: { total: 1200 }, totalCost: { costUsd: 0.04 } }, { agent: "b", status: "running" }] } as never, (i) => (i === 1 ? 0.5 : undefined));
		expect(run.steps[0]).toMatchObject({ tokens: 1200, cost: 0.04 });
		expect(run.steps[1]).toMatchObject({ cost: 0.5 });
		expect(run.steps[1].tokens).toBeUndefined();
	});

	it("adds up what a running step has spent from its session", async () => {
		const { root } = fixture();
		const runs = new SubagentRuns(async () => [root]);
		expect((await runs.list("/s/parent.jsonl")).map((r) => r.steps[0].cost)).toEqual([0.02, 0.02]);
		const charges = await runs.charges("/s/parent.jsonl");
		expect(charges.map((c) => [c.asyncRunId, c.cost, c.model]).sort()).toEqual([
			["a-run", 0.02, "openai-codex/gpt-5.6-luna"],
			["b-run", 0.02, "openai-codex/gpt-5.6-luna"],
		]);
		expect(await runs.charges("/s/nobody.jsonl")).toEqual([]);
	});
});
