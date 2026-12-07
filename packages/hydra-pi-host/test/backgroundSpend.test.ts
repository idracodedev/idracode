import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { DefaultResourceLoader, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiHost } from "../src/host.js";
import type { HostMessage, HostRequest, HydraAgentEvent, SessionInfo } from "../src/protocol.js";

// Use real session usage accounting and timers with synthetic child cost records
// and a fake pi-subagents RPC peer. No child process or provider requests.
describe("background subagent spending limits", () => {
	let host: PiHost;
	let cwd: string;
	let root: string;
	let messages: HostMessage[];
	let model: { provider: string; id: string };
	let stops: { runId: string; dir: string; owner?: string }[];
	let acceptStop: boolean;
	let fauxHandle: ReturnType<typeof fauxProvider>;
let nextId = 0;

	beforeEach(async () => {
		cwd = mkdtempSync(join(tmpdir(), "hydra-background-spend-"));
		root = join(cwd, "mock-subagents");
		vi.stubEnv("PI_SUBAGENTS_TEMP_ROOT", root);
		messages = [];
		stops = [];
		acceptStop = true;
		const settingsManager = SettingsManager.inMemory();
		const faux = fauxProvider();
		fauxHandle = faux;
		model = { provider: faux.models[0].provider, id: faux.models[0].id };
		const credentials = new InMemoryCredentialStore();
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const agentDir = join(cwd, ".agent");
		host = new PiHost((message) => messages.push(message), {
			agentDir, settingsManager, modelRuntime: runtime, childRuntime: false, faux: false, openCodeModels: false, storeApiKeys: false,
			resourceLoader: async (folder, extensions) => {
				const loader = new DefaultResourceLoader({
					cwd: folder, agentDir, settingsManager, noExtensions: true,
					extensionFactories: [...extensions, {
						name: "mock-subagent-rpc",
						factory: (pi) => {
							let owner: string | undefined;
							pi.on("session_start", (_event, ctx) => { owner = ctx.sessionManager.getSessionFile(); });
							pi.events.on("subagents:rpc:v1:request", (raw) => {
								const { version, method, requestId, params } = raw as { version: number; method: string; requestId: string; params: { runId: string; dir: string } };
								if (method !== "stop" || version !== 1) return;
								stops.push({ ...params, owner });
								pi.events.emit(`subagents:rpc:v1:reply:${requestId}`, { version, method, requestId, success: acceptStop, data: { runId: params.runId } });
							});
						},
					}],
				});
				await loader.reload();
				return loader;
			},
		});
		await call({ method: "setApiKey", params: { provider: model.provider, apiKey: "test" } });
	});

	afterEach(async () => {
		try {
			await host?.dispose();
		} finally {
			vi.unstubAllEnvs();
			// A prompt's snapshot git can still be finishing its init; give it a moment.
			for (let tries = 0; tries < 20; tries++) {
				try {
					rmSync(cwd, { force: true, recursive: true });
					break;
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
			}
		}
	});

	async function call<T>(request: Omit<HostRequest, "id">): Promise<T> {
		const id = ++nextId;
		await host.handle({ ...request, id } as HostRequest);
		const response = messages.find((m) => "id" in m && m.id === id);
		if (!response || !("ok" in response)) throw new Error("No response");
		if (!response.ok) throw new Error(response.error);
		return response.result as T;
	}

	function events(sessionId: string): HydraAgentEvent[] {
		return messages.flatMap((m) => "event" in m && m.event === "session" && m.sessionId === sessionId ? [m.data] : []);
	}

	async function parent() {
		const session = await call<SessionInfo>({ method: "createSession", params: { cwd, model } });
		if (!session.sessionFile) throw new Error("Expected a persistent session");
		return { ...session, sessionFile: session.sessionFile };
	}

	function run(id: string, sessionId: string, state = "running") {
		const dir = join(root, "async-subagent-runs", id);
		mkdirSync(dir, { recursive: true });
		const childFile = join(dir, "child.jsonl");
		const now = Date.now();
		const setState = (state: string) => writeFileSync(join(dir, "status.json"), JSON.stringify({
			runId: id, sessionId, state, startedAt: now,
			steps: [{ status: state, sessionFile: childFile, model: "anthropic/mock", startedAt: now }],
		}));
		setState(state);
		return {
			dir, setState,
			charge: (total: number) => writeFileSync(childFile, JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total } } } }) + "\n"),
		};
	}

	it("stops only the over-budget parent's background runs, even though no parent turn is running", async () => {
		const owner = await parent();
		const other = await parent();
		expect(owner.sessionFile).not.toBe(other.sessionFile);
		const running = run("running", owner.sessionFile);
		const queued = run("queued", owner.sessionFile, "queued");
		run("finished", owner.sessionFile, "complete").charge(0.125);
		run("other", other.sessionFile).charge(0.25);
		run("foreign", join(cwd, "foreign.jsonl")).charge(9);
		running.charge(0.25);
		await call({ method: "setSpendLimits", params: { perAgent: 1 } });
		await new Promise((resolve) => setTimeout(resolve, 1150));
		expect(stops).toEqual([]);

		running.charge(1.25);
		await expect.poll(() => events(owner.sessionId).find((event) => event.type === "spendLimit"), { timeout: 3000 })
			.toMatchObject({ scope: "agent", spent: 1.375, limit: 1, stopped: true, background: true });
		expect(events(owner.sessionId).some((event) => event.type === "agentStart")).toBe(false);
		// pi-subagents can take time to finalize a stop. Don't send duplicate stop requests while waiting.
		await new Promise((resolve) => setTimeout(resolve, 1150));
		expect(stops.sort((a, b) => a.runId.localeCompare(b.runId))).toEqual([
			{ runId: "queued", dir: queued.dir, owner: owner.sessionFile },
			{ runId: "running", dir: running.dir, owner: owner.sessionFile },
		]);
		running.setState("stopped"); // The runner, not the stop acknowledgement, confirms the terminal state.
		const { runs } = await call<{ runs: unknown[] }>({ method: "subagentRuns", params: { sessionId: owner.sessionId } });
		expect(runs).toContainEqual(expect.objectContaining({ id: "running", state: "stopped" }));
	});

	it("stops background runs across open agents at their combined daily limit", async () => {
		const first = await parent();
		const second = await parent();
		run("first", first.sessionFile).charge(0.5);
		run("second", second.sessionFile).charge(0.5);
		await call({ method: "setSpendLimits", params: { perDay: 1, perAgent: 0.75 } });
		for (const session of [first, second]) {
			await expect.poll(() => events(session.sessionId).find((event) => event.type === "spendLimit"), { timeout: 3000 })
				.toMatchObject({ scope: "day", spent: 1, limit: 1, stopped: true, background: true });
		}
		expect(stops.map(({ runId }) => runId).sort()).toEqual(["first", "second"]);
	});

	it("does not claim a stop after a rejected request, and retries", async () => {
		acceptStop = false;
		const owner = await parent();
		run("retry", owner.sessionFile).charge(2);
		await call({ method: "setSpendLimits", params: { perAgent: 1 } });
		await expect.poll(() => events(owner.sessionId).find((event) => event.type === "uiNotify" && event.message.includes("did not confirm")), { timeout: 3000 })
			.toMatchObject({ level: "warning" });
		expect(events(owner.sessionId).some((event) => event.type === "spendLimit")).toBe(false);
		acceptStop = true;
		await expect.poll(() => events(owner.sessionId).find((event) => event.type === "spendLimit"), { timeout: 3000 })
			.toMatchObject({ background: true });
		expect(stops).toHaveLength(2);
	});

	it("counts a closed session's unawaited background run in project spend and the daily limit", async () => {
		const owner = await parent();
		run("orphan", owner.sessionFile, "running").charge(0.5);
		// A turn, so the session file is persisted the way a real closed parent's is.
		fauxHandle.setResponses([fauxAssistantMessage("Noted.")]);
		await call({ method: "prompt", params: { sessionId: owner.sessionId, text: "remember this" } });
		const projects = () => call<{ projects: { cwd: string; today: number; total: number; listToday: number; listTotal: number }[] }>({ method: "projectSpend" });
		// While open, the run counts through the session's own accounting.
		expect((await projects()).projects.find((p) => p.cwd === cwd)).toMatchObject({ today: 0.5, listTotal: 0.5 });
		await call({ method: "disposeSession", params: { sessionId: owner.sessionId } });
		// Closed: still counted, from the saved session plus the run's charges.
		expect((await projects()).projects.find((p) => p.cwd === cwd)).toMatchObject({ today: 0.5, total: 0.5, listToday: 0.5, listTotal: 0.5 });
		// Reopened: the saved representation is skipped while open, so it counts once again.
		const reopened = await call<SessionInfo>({ method: "openSession", params: { sessionFile: owner.sessionFile } });
		expect((await projects()).projects.find((p) => p.cwd === cwd)).toMatchObject({ today: 0.5, listTotal: 0.5 });
		await call({ method: "disposeSession", params: { sessionId: reopened.sessionId } });
		// A new agent's daily limit sees the closed session's run too, above its cap.
		const next = await parent();
		await call({ method: "setSpendLimits", params: { perDay: 0.4 } });
		const usage = await call<{ limits?: { day?: { spent: number; limit: number } } }>({ method: "usage", params: { sessionId: next.sessionId } });
		expect(usage.limits?.day).toEqual({ spent: 0.5, limit: 0.4 });
	});
});
