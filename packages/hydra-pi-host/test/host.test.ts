import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	createExtensionRuntime,
	DefaultResourceLoader,
	type InlineExtension,
	ModelRuntime,
	type ResourceLoader,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerFauxTools } from "../src/faux.js";
import { compareUrl } from "../src/worktrees.js";
import { PiHost } from "../src/host.js";
import type { HostMessage, HostRequest, HydraAgentEvent, LoginEvent } from "../src/protocol.js";

const emptyLoader = (): ResourceLoader => ({
	getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
	getSkills: () => ({ skills: [], diagnostics: [] }),
	getPrompts: () => ({ prompts: [], diagnostics: [] }),
	getThemes: () => ({ themes: [], diagnostics: [] }),
	getAgentsFiles: () => ({ agentsFiles: [] }),
	getSystemPrompt: () => "You are a test agent.",
	getAppendSystemPrompt: () => [],
	getSystemPromptSource: () => undefined,
	getAppendSystemPromptSources: () => [],
	extendResources: () => {},
	reload: async () => {},
});

/** A runtime with pi's built-in catalog, in-memory credentials and no network or files. */
function testRuntime(credentials = new InMemoryCredentialStore()): Promise<ModelRuntime> {
	return ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
}

describe("PiHost", () => {
	let faux: FauxProviderHandle;
	let host: PiHost;
	let messages: HostMessage[];
	let cwd: string;
	let worktreeRoot: string;
	let nextId = 1;

	const settings = () => SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } });

	beforeEach(async () => {
		faux = fauxProvider({ tokensPerSecond: 10_000 });
		messages = [];
		cwd = mkdtempSync(join(tmpdir(), "hydra-pi-host-"));
		worktreeRoot = mkdtempSync(join(tmpdir(), "hydra-worktrees-"));
		const runtime = await testRuntime();
		runtime.registerNativeProvider(faux.provider);
		host = new PiHost((m) => messages.push(m), {
			agentDir: join(cwd, ".agent"),
			modelRuntime: runtime,
			settingsManager: settings(),
			worktreeRoot,
			resourceLoader: emptyLoader,
			tools: ["read"],
			faux: false,
		});
		await host.handle({ id: 0, method: "setApiKey", params: { provider: faux.models[0].provider, apiKey: "test" } });
	});

	afterEach(async () => {
		await host.dispose();
	});

	async function call<R>(req: Omit<HostRequest, "id">): Promise<R> {
		const id = nextId++;
		await host.handle({ ...req, id } as HostRequest);
		const res = messages.find((m) => "id" in m && m.id === id);
		if (!res || !("ok" in res)) throw new Error("no response");
		if (!res.ok) throw new Error(res.error);
		return res.result as R;
	}

	function eventsFor(sessionId: string): HydraAgentEvent[] {
		return messages.flatMap((m) => ("event" in m && m.event === "session" && m.sessionId === sessionId ? [m.data] : []));
	}

	async function waitForEnd(sessionId: string) {
		for (let i = 0; i < 200; i++) {
			if (eventsFor(sessionId).some((e) => e.type === "agentEnd")) return;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error("agent did not finish");
	}

	async function waitForEvent<T extends HydraAgentEvent["type"]>(sessionId: string, type: T): Promise<Extract<HydraAgentEvent, { type: T }>> {
		for (let i = 0; i < 300; i++) {
			const found = eventsFor(sessionId).find((e) => e.type === type);
			if (found) return found as Extract<HydraAgentEvent, { type: T }>;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`no ${type} event`);
	}

	const model = () => ({ provider: faux.models[0].provider, id: faux.models[0].id });

	it("says hello with the protocol and pi versions", async () => {
		const hello = await call<{ protocol: number; piVersion: string }>({ method: "hello" });
		expect(hello.protocol).toBe(1);
		expect(hello.piVersion).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("streams text deltas for a prompt", async () => {
		faux.setResponses([fauxAssistantMessage("The loop increments attempt twice.")]);
		const s = await call<{ sessionId: string }>({
			method: "createSession",
			params: { cwd, model: model(), persist: false },
		});
		const res = await call<{ accepted: boolean }>({
			method: "prompt",
			params: { sessionId: s.sessionId, text: "why do retries stop?" },
		});
		expect(res.accepted).toBe(true);
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		const text = events.flatMap((e) => (e.type === "textDelta" ? [e.delta] : [])).join("");
		expect(text).toBe("The loop increments attempt twice.");
		expect(events[0]).toEqual({ type: "agentStart" });
		expect(events.at(-1)).toEqual({ type: "agentEnd" });
	});

	it("reports what an agent has cost and how full its context is", async () => {
		faux.setResponses([fauxAssistantMessage("Done.")]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		type U = import("../src/protocol.js").SessionUsage;
		const before = await call<U>({ method: "usage", params: { sessionId: s.sessionId } });
		expect(before).toMatchObject({ cost: 0, subscription: false, tokens: { total: 0 } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "count the files" } });
		await waitForEnd(s.sessionId);
		const after = await call<U>({ method: "usage", params: { sessionId: s.sessionId } });
		expect(after.tokens.total).toBeGreaterThan(0);
		expect(after.context?.window).toBeGreaterThan(0);
		expect(after.context?.tokens).toBeGreaterThan(0);
	});

	it("compacts on request, marks it in the history and toggles auto-compaction", async () => {
		faux.setResponses([fauxAssistantMessage("First answer."), fauxAssistantMessage("Second answer."), fauxAssistantMessage("Summary: the user asked twice."), fauxAssistantMessage("Summary of the split turn.")]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		for (const [i, text] of ["first question", "second question"].entries()) {
			await call({ method: "prompt", params: { sessionId: s.sessionId, text } });
			for (let t = 0; t < 200 && eventsFor(s.sessionId).filter((e) => e.type === "agentEnd").length <= i; t++) await new Promise((r) => setTimeout(r, 10));
		}
		const result = await call<{ tokensBefore: number }>({ method: "compact", params: { sessionId: s.sessionId, instructions: "keep the questions" } });
		expect(result.tokensBefore).toBeGreaterThan(0);
		const end = eventsFor(s.sessionId).find((e) => e.type === "compaction" && e.phase === "end");
		expect(end).toMatchObject({ reason: "manual", tokensBefore: result.tokensBefore });
		const opened = await call<{ history: { kind: string }[] }>({ method: "attachSession", params: { sessionId: s.sessionId } });
		// The transcript keeps what was summarized, with the marker after it.
		expect(opened.history.map((h) => h.kind)).toEqual(["user", "assistant", "user", "assistant", "compaction"]);

		type U = import("../src/protocol.js").SessionUsage;
		const on = await call<U>({ method: "usage", params: { sessionId: s.sessionId } });
		await call({ method: "setAutoCompaction", params: { sessionId: s.sessionId, enabled: !on.autoCompaction } });
		const off = await call<U>({ method: "usage", params: { sessionId: s.sessionId } });
		expect(off.autoCompaction).toBe(!on.autoCompaction);
	});

	it("refuses messages past a spending limit and stops an agent that goes over it", async () => {
		// Faux replies are free, so today's spend comes from a session saved earlier.
		const saved = join(cwd, ".agent", "sessions", "--elsewhere--");
		mkdirSync(saved, { recursive: true });
		const reply = { type: "message", message: { role: "assistant", provider: "anthropic", timestamp: Date.now(), usage: { cost: { total: 2 } } } };
		writeFileSync(join(saved, "earlier.jsonl"), JSON.stringify(reply) + "\n");
		writeFileSync(join(cwd, "notes.txt"), "hello");

		type U = import("../src/protocol.js").SessionUsage;
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		faux.setResponses([
			async () => {
				// The limit is set while the agent works; the next turn must not run.
				await call({ method: "setSpendLimits", params: { perDay: 1 } });
				return fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
			},
			async () => {
				await new Promise((r) => setTimeout(r, 500));
				return fauxAssistantMessage("Should have been stopped.");
			},
		]);
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "read it" } });
		const stop = await waitForEvent(s.sessionId, "spendLimit");
		expect(stop).toMatchObject({ scope: "day", spent: 2, limit: 1, stopped: true });
		await waitForEnd(s.sessionId);
		expect(eventsFor(s.sessionId).some((e) => e.type === "textDelta" && e.delta.includes("stopped"))).toBe(false);

		const refused = await call<{ accepted: boolean; blocked?: string }>({ method: "prompt", params: { sessionId: s.sessionId, text: "again" } });
		expect(refused).toEqual({ accepted: false, blocked: "spendLimit" });
		expect(eventsFor(s.sessionId).filter((e) => e.type === "spendLimit").at(-1)).toMatchObject({ stopped: false });
		const usage = await call<U>({ method: "usage", params: { sessionId: s.sessionId } });
		expect(usage.limits).toEqual({ day: { spent: 2, limit: 1 } });

		// An agent limit with room left, and more allowed after it.
		await call({ method: "setSpendLimits", params: { perAgent: 0.5 } });
		expect((await call<U>({ method: "usage", params: { sessionId: s.sessionId } })).limits).toEqual({ agent: { spent: 0, limit: 0.5 } });
		await call({ method: "allowMoreSpend", params: { sessionId: s.sessionId } });
		await call({ method: "setSpendLimits", params: {} });
		expect((await call<U>({ method: "usage", params: { sessionId: s.sessionId } })).limits).toBeUndefined();
	});

	it("reports tool calls with their results", async () => {
		writeFileSync(join(cwd, "notes.txt"), "hello from disk");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("It says hello.")),
		]);
		const s = await call<{ sessionId: string }>({
			method: "createSession",
			params: { cwd, model: model(), persist: false },
		});
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "read notes.txt" } });
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		const start = events.find((e) => e.type === "toolStart");
		const end = events.find((e) => e.type === "toolEnd");
		expect(start).toMatchObject({ toolName: "read", args: { path: "notes.txt" } });
		expect(end).toMatchObject({ toolName: "read", isError: false });
		expect(end && "text" in end && end.text).toContain("hello from disk");
	});

	/** A host that loads Hydra's own extensions (edit snapshots, shell tracking). */
	async function withExtensions(tools: string[], packages: InlineExtension[] = []) {
		await host.dispose();
		const runtime = await testRuntime();
		runtime.registerNativeProvider(faux.provider);
		host = new PiHost((m) => messages.push(m), {
			agentDir: join(cwd, ".agent"),
			modelRuntime: runtime,
			settingsManager: settings(),
			worktreeRoot,
			resourceLoader: async (dir, extensions) => {
				const loader = new DefaultResourceLoader({
					cwd: dir,
					agentDir: join(cwd, ".agent"),
					settingsManager: settings(),
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					systemPrompt: "You are a test agent.",
					extensionFactories: [...extensions, ...packages],
				});
				await loader.reload();
				return loader;
			},
			tools,
			faux: false,
		});
	}

	it("snapshots files before the agent edits or writes them", async () => {
		await withExtensions(["read", "edit", "write"]);
		writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "new.txt", content: "fresh\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "change things" } });
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		const snapshots = events.filter((e) => e.type === "fileSnapshot");
		expect(snapshots).toMatchObject([
			{ path: join(cwd, "a.txt"), before: "one\ntwo\n" },
			{ path: join(cwd, "new.txt"), before: null },
		]);
		// Each snapshot comes before its tool's result.
		const first = snapshots[0] as Extract<HydraAgentEvent, { type: "fileSnapshot" }>;
		const end = events.findIndex((e) => e.type === "toolEnd" && e.toolCallId === first.toolCallId);
		expect(events.indexOf(first)).toBeLessThan(end);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\nTWO\n");
		expect(existsSync(join(cwd, "new.txt"))).toBe(true);
	});

	it("snapshots the files a shell command changed", async () => {
		await withExtensions(["bash"]);
		writeFileSync(join(cwd, "a.txt"), "one\n");
		writeFileSync(join(cwd, "same.txt"), "untouched\n");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf 'two\\n' >> a.txt && printf 'b\\n' > b.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run it" } });
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		const snapshots = events.filter((e) => e.type === "fileSnapshot");
		expect(snapshots).toEqual([
			expect.objectContaining({ path: join(cwd, "a.txt"), before: "one\n" }),
			expect.objectContaining({ path: join(cwd, "b.txt"), before: null }),
		]);
		const end = events.findIndex((e) => e.type === "toolEnd");
		expect(events.indexOf(snapshots[1] as HydraAgentEvent)).toBeLessThan(end);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\n");
	});

	it("asks before shell commands when told to, and skips declined ones", async () => {
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf x > skipped.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf y > ran.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run them" } });
		const requests = async (n: number) => {
			for (let i = 0; i < 300; i++) {
				const found = eventsFor(s.sessionId).filter((e) => e.type === "approvalRequest");
				if (found.length >= n) return found as Extract<HydraAgentEvent, { type: "approvalRequest" }>[];
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error("no approval request");
		};
		const [first] = await requests(1);
		expect(first).toMatchObject({ toolName: "bash", command: "printf x > skipped.txt" });
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: first!.toolCallId, allow: false } });
		const second = (await requests(2))[1]!;
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: second.toolCallId, allow: true } });
		await waitForEnd(s.sessionId);

		expect(existsSync(join(cwd, "skipped.txt"))).toBe(false);
		expect(readFileSync(join(cwd, "ran.txt"), "utf8")).toBe("y");
		const ends = eventsFor(s.sessionId).filter((e) => e.type === "toolEnd");
		expect(ends.map((e) => (e as { isError: boolean }).isError)).toEqual([true, false]);
		expect((ends[0] as { text: string }).text).toContain("skipped");
	});

	it("runs allowed plain commands without asking, but not compound ones", async () => {
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "ask", allowed: ["touch"] } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "touch allowed.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "touch x.txt && touch y.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run them" } });
		const request = await waitForEvent(s.sessionId, "approvalRequest");
		expect(request.command).toBe("touch x.txt && touch y.txt");
		expect(existsSync(join(cwd, "allowed.txt"))).toBe(true);
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: request.toolCallId, allow: false } });
		await waitForEnd(s.sessionId);
		expect(eventsFor(s.sessionId).filter((e) => e.type === "approvalRequest")).toHaveLength(1);
	});

	it("lets the reviewer model allow safe commands in auto mode, and asks about the rest", async () => {
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "auto" } });
		const reviewed: string[] = [];
		const reviewer = (verdict: string) => (context: { messages: { content: unknown }[] }) => {
			// This test provider puts the system prompt in as the first message.
			expect(String(context.messages[0]?.content)).toContain("You review shell commands");
			reviewed.push(String(context.messages.at(-1)?.content));
			return fauxAssistantMessage(verdict);
		};
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf y > safe.txt" }), { stopReason: "toolUse" }),
			reviewer("ALLOW\nWrites one file in the workspace."),
			fauxAssistantMessage(fauxToolCall("bash", { command: "rm -rf ~/stuff" }), { stopReason: "toolUse" }),
			reviewer("ASK: deletes files outside the workspace."),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "tidy up" } });
		const request = await waitForEvent(s.sessionId, "approvalRequest");
		expect(request).toMatchObject({ command: "rm -rf ~/stuff", reason: "deletes files outside the workspace." });
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: request.toolCallId, allow: false } });
		await waitForEnd(s.sessionId);

		expect(readFileSync(join(cwd, "safe.txt"), "utf8")).toBe("y");
		expect(reviewed[0]).toContain("<request>\ntidy up\n</request>");
		expect(reviewed[0]).toContain("<command>\nprintf y > safe.txt\n</command>");
		expect(reviewed[0]).toContain("may be vague, or cover more work than this one call");
		const reviews = eventsFor(s.sessionId).filter((e) => e.type === "commandReview");
		expect(reviews.map((e) => (e as { state: string }).state)).toEqual(["reviewing", "allowed", "reviewing"]);
		expect(reviews[1]).toMatchObject({ reason: "Writes one file in the workspace." });
	});

	it("blocks file edits in read-only mode", async () => {
		await withExtensions(["edit"]);
		await call({ method: "setPermissions", params: { mode: "readOnly" } });
		writeFileSync(join(cwd, "a.txt"), "one\n");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "edit it" } });
		await waitForEnd(s.sessionId);

		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\n");
		const events = eventsFor(s.sessionId);
		expect(events.some((e) => e.type === "fileSnapshot")).toBe(false);
		const end = events.find((e) => e.type === "toolEnd") as { isError: boolean; text: string };
		expect(end).toMatchObject({ isError: true });
		expect(end.text).toContain("Read-only mode");
	});

	/** Tools the way pi packages add them: one that writes (`faux_note`), one that says it only reads. */
	const packageTools: InlineExtension[] = [
		{ name: "notes", factory: (pi) => registerFauxTools(pi, cwd) },
		{
			name: "lookup",
			factory: (pi) =>
				pi.registerTool({
					name: "lookup",
					label: "Lookup",
					description: "Look something up locally.",
					parameters: { type: "object", properties: { q: { type: "string" } } } as never,
					annotations: { readOnlyHint: true },
					execute: async () => ({ content: [{ type: "text", text: "found" }], details: undefined }),
				}),
		},
	];

	it("asks before package tools too, and reviews the files they change", async () => {
		await withExtensions(["read", "faux_note", "lookup"], packageTools);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		writeFileSync(join(cwd, "notes.txt"), "one\n");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("faux_note", { path: "notes.txt", text: "skipped" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("lookup", { q: "x" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("faux_note", { path: "notes.txt", text: "two" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "take notes" } });
		const first = await waitForEvent(s.sessionId, "approvalRequest");
		expect(first.toolName).toBe("faux_note");
		expect(JSON.parse(first.command)).toEqual({ path: "notes.txt", text: "skipped" });
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: first.toolCallId, allow: false } });
		for (let i = 0; i < 300 && eventsFor(s.sessionId).filter((e) => e.type === "approvalRequest").length < 2; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		const requests = eventsFor(s.sessionId).filter((e) => e.type === "approvalRequest") as Extract<HydraAgentEvent, { type: "approvalRequest" }>[];
		// The read-only lookup ran without asking; only the second note asks.
		expect(requests).toHaveLength(2);
		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: requests[1]!.toolCallId, allow: true } });
		await waitForEnd(s.sessionId);

		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("one\ntwo\n");
		const events = eventsFor(s.sessionId);
		const ends = events.filter((e) => e.type === "toolEnd") as { toolName: string; isError: boolean; text: string }[];
		expect(ends.map((e) => [e.toolName, e.isError])).toEqual([
			["faux_note", true],
			["lookup", false],
			["faux_note", false],
		]);
		expect(ends[0]!.text).toContain("skipped this faux_note call");
		const snapshot = events.find((e) => e.type === "fileSnapshot") as { toolCallId: string; path: string; before: string | null };
		expect(snapshot).toMatchObject({ toolCallId: requests[1]!.toolCallId, before: "one\n" });
		expect(snapshot.path).toMatch(/notes\.txt$/);
	});

	it("describes the harness, switches tools, reloads and keeps the last request", async () => {
		// pi-ai's faux provider builds no request body; report one like Idra's faux does.
		const { reportPayload } = await import("../src/faux.js");
		const stream = faux.provider.stream.bind(faux.provider);
		faux.provider.stream = (m, c, o) => (reportPayload(m, c, o as never), stream(m, c, o));
		const streamSimple = faux.provider.streamSimple.bind(faux.provider);
		faux.provider.streamSimple = (m, c, o) => (reportPayload(m, c, o as never), streamSimple(m, c, o));
		await withExtensions(["read", "bash", "lookup"], packageTools);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		type H = import("../src/protocol.js").HarnessInfo;
		const before = await call<H>({ method: "harness", params: { sessionId: s.sessionId } });
		const tools = Object.fromEntries(before.tools.map((t) => [t.name, t]));
		expect(tools.read).toMatchObject({ active: true, source: "builtin" });
		expect(tools.bash).toMatchObject({ active: true, source: "builtin" });
		expect(tools.lookup?.active).toBe(true);
		expect(before.tools[0]!.source).toBe("builtin");
		// Idra's own extensions are hidden from the list.
		expect(before.extensions.map((e) => e.name)).not.toContain("hydra-inspector");
		expect(before.systemPrompt).toContain("You are a test agent.");
		expect(before.hasRequest).toBe(false);
		expect(before.settingsFiles.user).toBe(join(cwd, ".agent", "settings.json"));
		// Token estimates: each tool has a cost, the active ones add up to the tools budget.
		expect(tools.read!.tokens).toBeGreaterThan(10);
		const b = before.budget;
		expect(b.tools).toBe(before.tools.filter((t) => t.active).reduce((n, t) => n + (t.tokens ?? 0), 0));
		expect(b.systemPrompt).toBe(Math.ceil(before.systemPrompt.length / 4));
		expect(b.base + b.append + b.context + b.skills).toBe(b.systemPrompt);
		expect(b.total).toBe(b.systemPrompt + b.tools);

		const after = await call<H>({ method: "setTools", params: { sessionId: s.sessionId, active: ["read", "lookup"] } });
		expect(after.tools.find((t) => t.name === "bash")?.active).toBe(false);
		expect(after.budget.tools).toBe(b.tools - tools.bash!.tokens!);
		expect(eventsFor(s.sessionId)).toContainEqual({ type: "harnessChanged" });

		faux.setResponses([fauxAssistantMessage(fauxText("Hi."))]);
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "hello there" } });
		await waitForEnd(s.sessionId);
		const last = await call<{ request?: { json: string; at: string; model?: { id: string } } }>({ method: "lastRequest", params: { sessionId: s.sessionId } });
		expect(eventsFor(s.sessionId)).toContainEqual({ type: "providerRequest" });
		expect(last.request?.json).toContain("hello there");
		expect(last.request?.json).toContain("You are a test agent.");
		expect(last.request?.model?.id).toBe(model().id);
		expect((await call<H>({ method: "harness", params: { sessionId: s.sessionId } })).hasRequest).toBe(true);

		const reloaded = await call<H>({ method: "reloadHarness", params: { sessionId: s.sessionId } });
		// A reload keeps the tools the user switched off.
		expect(reloaded.tools.find((t) => t.name === "bash")?.active).toBe(false);
		expect(reloaded.tools.find((t) => t.name === "lookup")?.active).toBe(true);
	});

	it("saves the tools switched on as user or project defaults", async () => {
		await withExtensions(["read", "bash", "lookup"], packageTools);
		type H = import("../src/protocol.js").HarnessInfo;
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		const all = (await call<H>({ method: "harness", params: { sessionId: s.sessionId } })).tools.map((t) => t.name);
		const on = (names: string[]) => all.filter((n) => names.includes(n) || !["bash", "lookup"].includes(n));

		await call<H>({ method: "setTools", params: { sessionId: s.sessionId, active: on(["bash"]) } });
		const user = await call<H>({ method: "saveDefaultTools", params: { sessionId: s.sessionId, scope: "user" } });
		expect(user.defaultTools.user).toContain("-lookup");
		expect(user.defaultTools.user).not.toContain("-bash");
		expect(user.defaultTools.project).toBeUndefined();
		expect(eventsFor(s.sessionId)).toContainEqual({ type: "harnessChanged" });

		// The project's list only says how it differs from the user's.
		await call<H>({ method: "setTools", params: { sessionId: s.sessionId, active: on(["lookup"]) } });
		const project = await call<H>({ method: "saveDefaultTools", params: { sessionId: s.sessionId, scope: "project" } });
		expect(project.defaultTools.project).toEqual(["-bash", "+lookup"]);

		// A new agent starts with them, extension tools included.
		const next = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		const tools = (await call<H>({ method: "harness", params: { sessionId: next.sessionId } })).tools;
		expect(tools.find((t) => t.name === "lookup")?.active).toBe(true);
		await call<H>({ method: "setTools", params: { sessionId: s.sessionId, active: on(["bash", "lookup"]) } });
		await call<H>({ method: "saveDefaultTools", params: { sessionId: s.sessionId, scope: "project" } });
		await call<H>({ method: "setTools", params: { sessionId: s.sessionId, active: on([]) } });
		const cleared = await call<H>({ method: "saveDefaultTools", params: { sessionId: s.sessionId, scope: "user" } });
		expect(cleared.defaultTools.user).toEqual(["-bash", "-lookup"]);
		const third = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		const thirdTools = (await call<H>({ method: "harness", params: { sessionId: third.sessionId } })).tools;
		// The project's +lookup wins over the user's -lookup.
		expect(thirdTools.find((t) => t.name === "lookup")?.active).toBe(true);
	});

	it("computes the smallest defaultTools list", async () => {
		const { defaultToolsFor, applyToolList } = await import("../src/harness.js");
		const tools = [
			{ name: "read", active: true, builtin: true },
			{ name: "bash", active: false, builtin: true },
			{ name: "grep", active: true, builtin: true },
			{ name: "lookup", active: false, builtin: false },
			{ name: "web", active: true, builtin: false },
		];
		expect(defaultToolsFor(tools, "user", undefined)).toEqual(["-bash", "+grep", "-lookup"]);
		expect(defaultToolsFor(tools, "project", ["read", "grep", "-web"])).toEqual(["-lookup", "+web"]);
		expect(defaultToolsFor(tools, "project", ["-bash", "+grep", "-lookup"])).toEqual([]);
		expect(applyToolList(["read", "bash"], ["-bash", "+grep"])).toEqual(["read", "grep"]);
		expect(applyToolList(["read", "bash"], ["ls", "+grep"])).toEqual(["ls", "grep"]);
	});

	it("records request bodies with huge strings cut", async () => {
		const { requestInfo } = await import("../src/harness.js");
		const info = requestInfo({ system: "x".repeat(250_000), n: 1 }, { provider: "p", id: "m" }, new Date(0));
		expect(info.at).toBe("1970-01-01T00:00:00.000Z");
		expect(info.json).toContain("[50000 more characters]");
		expect(JSON.parse(info.json).n).toBe(1);
	});

	/** The `uiRequest`s so far, once there are at least `count`. */
	async function uiRequests(sessionId: string, count: number) {
		for (let i = 0; i < 300; i++) {
			const found = eventsFor(sessionId).filter((e) => e.type === "uiRequest") as Extract<HydraAgentEvent, { type: "uiRequest" }>[];
			if (found.length >= count) return found;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`fewer than ${count} uiRequest events`);
	}

	it("passes a package's questions to the workbench and its answers back", async () => {
		await withExtensions(["read", "faux_ask"], packageTools);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		faux.setResponses([fauxAssistantMessage(fauxToolCall("faux_ask", {}), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Done."))]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "pick one" } });
		const [select] = await uiRequests(s.sessionId, 1);
		expect(select).toMatchObject({ kind: "select", title: "Pick a color", options: ["Red", "Green", "Blue"] });
		// An answer for another session, or one that is not an option, does not count.
		await call({ method: "answerUi", params: { sessionId: "other", requestId: select!.requestId, value: "Red" } });
		await call({ method: "answerUi", params: { sessionId: s.sessionId, requestId: select!.requestId, value: "Green" } });
		const confirm = (await uiRequests(s.sessionId, 2))[1]!;
		expect(confirm).toMatchObject({ kind: "confirm", title: "Use Green?", message: "The faux package will remember it." });
		await call({ method: "answerUi", params: { sessionId: s.sessionId, requestId: confirm.requestId, value: true } });
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		// faux_ask says it only reads, so it ran without an approval card.
		expect(events.some((e) => e.type === "approvalRequest")).toBe(false);
		expect(events).toContainEqual({ type: "uiStatus", key: "faux", text: "Color: Green" });
		expect(events).toContainEqual({ type: "uiNotify", message: "Faux color set to Green.", level: "info" });
		const end = events.find((e) => e.type === "toolEnd") as { text: string };
		expect(end.text).toContain("The user picked Green.");
	});

	it("dismisses a package's question when the user stops the agent", async () => {
		await withExtensions(["read", "faux_ask"], packageTools);
		faux.setResponses([fauxAssistantMessage(fauxToolCall("faux_ask", {}), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("Done."))]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "pick one" } });
		const [select] = await uiRequests(s.sessionId, 1);
		await call({ method: "abort", params: { sessionId: s.sessionId } });
		await waitForEnd(s.sessionId);
		expect(eventsFor(s.sessionId)).toContainEqual({ type: "uiDismiss", requestId: select!.requestId });
		expect(eventsFor(s.sessionId).filter((e) => e.type === "uiRequest")).toHaveLength(1);
	});

	it("lets the model ask the user with ask_user, with choices or the user's own words", async () => {
		await withExtensions(["read", "ask_user"]);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		const ask = (args: object) => fauxAssistantMessage(fauxToolCall("ask_user", args), { stopReason: "toolUse" });
		faux.setResponses([
			ask({ question: "Which runner?", options: ["Vitest", "Jest"] }),
			ask({ question: "Which runner?", options: ["Vitest", "Jest"] }),
			ask({ question: "Name the file" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "set up tests" } });
		const answer = async (n: number, value: string | undefined) => {
			const req = (await uiRequests(s.sessionId, n))[n - 1]!;
			await call({ method: "answerUi", params: { sessionId: s.sessionId, requestId: req.requestId, ...(value === undefined ? {} : { value }) } });
			return req;
		};
		expect(await answer(1, "Vitest")).toMatchObject({ kind: "select", title: "Which runner?", options: ["Vitest", "Jest", "Something else…"] });
		await answer(2, "Something else…");
		expect(await answer(3, "  Bun test  ")).toMatchObject({ kind: "input", title: "Which runner?" });
		expect(await answer(4, undefined)).toMatchObject({ kind: "input", title: "Name the file" });
		await waitForEnd(s.sessionId);

		const events = eventsFor(s.sessionId);
		expect(events.some((e) => e.type === "approvalRequest")).toBe(false);
		const ends = events.filter((e) => e.type === "toolEnd") as { text: string }[];
		expect(ends.map((e) => e.text)).toEqual([
			"The user answered: Vitest",
			"The user answered: Bun test",
			expect.stringContaining("dismissed the question"),
		]);
	});

	it("runs package tools on the allow-list without asking", async () => {
		await withExtensions(["read", "faux_note"], packageTools);
		await call({ method: "setPermissions", params: { mode: "readOnly", allowed: ["tool:faux_note"] } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("faux_note", { path: "b.txt", text: "y" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "note it" } });
		await waitForEnd(s.sessionId);
		expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("y\n");
		expect(eventsFor(s.sessionId).some((e) => e.type === "approvalRequest")).toBe(false);
	});

	it("has the reviewer look at package tools in auto mode", async () => {
		await withExtensions(["read", "faux_note"], packageTools);
		await call({ method: "setPermissions", params: { mode: "auto" } });
		const reviewed: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("faux_note", { path: "a.txt", text: "x" }), { stopReason: "toolUse" }),
			(context: { messages: { content: unknown }[] }) => {
				reviewed.push(String(context.messages.at(-1)?.content));
				return fauxAssistantMessage("ALLOW\nWrites one note in the workspace.");
			},
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "note it" } });
		await waitForEnd(s.sessionId);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("x\n");
		expect(reviewed[0]).toContain('<tool name="faux_note">');
		expect(reviewed[0]).toContain('"path": "a.txt"');
		expect(eventsFor(s.sessionId).some((e) => e.type === "approvalRequest")).toBe(false);
	});

	describe("worktrees", () => {
		const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
		type Info = { sessionId: string; cwd: string; worktree?: { path: string; branch: string; project: string; base: string } };

		function initRepo() {
			sh(cwd, "init", "-q", "-b", "main");
			sh(cwd, "config", "user.email", "test@example.com");
			sh(cwd, "config", "user.name", "Test");
			writeFileSync(join(cwd, ".gitignore"), ".agent/\n");
			writeFileSync(join(cwd, "a.txt"), "one\n");
			sh(cwd, "add", ".");
			sh(cwd, "commit", "-q", "-m", "start");
		}

		it("says whether a folder can have worktrees", async () => {
			expect(await call({ method: "gitInfo", params: { cwd } })).toEqual({ repo: false });
			initRepo();
			expect(await call({ method: "gitInfo", params: { cwd } })).toEqual({ repo: true, branch: "main" });
		});

		it("starts an agent in a worktree of its own, listed under its project", async () => {
			initRepo();
			faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
			const s = await call<Info>({ method: "createSession", params: { cwd, model: model(), worktree: { name: "Fix Login!" } } });
			expect(s.worktree).toMatchObject({ branch: "hydra/fix-login", project: cwd, base: "main" });
			expect(s.cwd).toBe(s.worktree!.path);
			expect(s.cwd.startsWith(worktreeRoot)).toBe(true);
			expect(readFileSync(join(s.cwd, "a.txt"), "utf8")).toBe("one\n");
			await call({ method: "prompt", params: { sessionId: s.sessionId, text: "say ok" } });
			await waitForEnd(s.sessionId);

			const { agents } = await call<{ agents: Info[] }>({ method: "listAgents" });
			expect(agents[0]!.worktree?.project).toBe(cwd);
			const { projects } = await call<{ projects: { cwd: string }[] }>({ method: "listProjects" });
			expect(projects.map((p) => p.cwd)).toEqual([cwd]);
			const { sessions } = await call<{ sessions: { worktree?: { branch: string } }[] }>({ method: "listSessions", params: { cwd } });
			expect(sessions.map((x) => x.worktree?.branch)).toEqual(["hydra/fix-login"]);

			// A second agent with the same name gets its own branch.
			const t = await call<Info>({ method: "createSession", params: { cwd, model: model(), persist: false, worktree: { name: "fix login" } } });
			expect(t.worktree?.branch).toBe("hydra/fix-login-2");
		});

		it("merges a worktree's work back, once its agent is closed", async () => {
			initRepo();
			const s = await call<Info>({ method: "createSession", params: { cwd, model: model(), persist: false, worktree: true } });
			const path = s.worktree!.path;
			writeFileSync(join(path, "b.txt"), "new\n");
			const status = await call<{ dirty: string[]; commits: number; into: string }>({ method: "worktreeStatus", params: { path } });
			expect(status).toMatchObject({ dirty: ["b.txt"], commits: 0, into: "main" });

			await expect(call({ method: "finishWorktree", params: { path, action: "merge" } })).rejects.toThrow(/still open/);
			const done = await call<{ summary: string }>({ method: "finishWorktree", params: { path, action: "merge", message: "Add b", closeAgents: true } });
			expect(done.summary).toMatch(/^Merged hydra\/agent-\w+ into main/);
			expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("new\n");
			expect(existsSync(path)).toBe(false);
			expect(sh(cwd, "branch", "--list", "hydra/*")).toBe("");
			expect((await call<{ agents: unknown[] }>({ method: "listAgents" })).agents).toEqual([]);
			expect((await call<{ worktrees: unknown[] }>({ method: "listWorktrees", params: {} })).worktrees).toEqual([]);
		});

		it("undoes a merge with conflicts and keeps the worktree", async () => {
			initRepo();
			const s = await call<Info>({ method: "createSession", params: { cwd, model: model(), persist: false, worktree: { name: "clash" } } });
			const path = s.worktree!.path;
			writeFileSync(join(path, "a.txt"), "theirs\n");
			writeFileSync(join(cwd, "a.txt"), "ours\n");
			sh(cwd, "commit", "-q", "-am", "ours");
			await expect(call({ method: "finishWorktree", params: { path, action: "merge", closeAgents: true } })).rejects.toThrow(/conflicts in a\.txt/);
			expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("ours\n");
			expect(sh(cwd, "status", "--porcelain")).toBe("");
			expect(existsSync(path)).toBe(true);
			// Its work was committed to the branch, and can still be kept as a branch.
			await call({ method: "finishWorktree", params: { path, action: "keep" } });
			expect(sh(cwd, "show", "hydra/clash:a.txt")).toBe("theirs");
		});

		it("lets an orchestrator make worktrees for subagents and finish them, asking before it finishes one", async () => {
			initRepo();
			await withExtensions(["read", "worktree_create", "worktree_finish"]);
			await call({ method: "setPermissions", params: { mode: "ask" } });
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree_create", { name: "part one" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxText("made it")),
			]);
			const s = await call<Info>({ method: "createSession", params: { cwd, model: model(), persist: false } });
			await call({ method: "prompt", params: { sessionId: s.sessionId, text: "split the work" } });
			await waitForEnd(s.sessionId);
			const created = eventsFor(s.sessionId).find((e) => e.type === "toolEnd") as { text: string };
			expect(created.text).toMatch(/^Created worktree .* on branch hydra\/part-one \(from main\)/);
			expect(eventsFor(s.sessionId).some((e) => e.type === "approvalRequest")).toBe(false);
			const [made] = (await call<{ worktrees: { path: string }[] }>({ method: "listWorktrees", params: { project: cwd } })).worktrees;
			writeFileSync(join(made!.path, "c.txt"), "sub\n");

			messages.length = 0;
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree_finish", { path: made!.path, action: "merge", message: "Part one" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxText("merged")),
			]);
			await call({ method: "prompt", params: { sessionId: s.sessionId, text: "merge it" } });
			const ask = await waitForEvent(s.sessionId, "approvalRequest");
			expect(ask.toolName).toBe("worktree_finish");
			await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: ask.toolCallId, allow: true } });
			await waitForEnd(s.sessionId);
			const finished = eventsFor(s.sessionId).find((e) => e.type === "toolEnd") as { text: string };
			expect(finished.text).toBe("Merged hydra/part-one into main.");
			expect(readFileSync(join(cwd, "c.txt"), "utf8")).toBe("sub\n");
		});

		it("makes pull request links for common hosts", () => {
			expect(compareUrl("git@github.com:me/app.git", "main", "hydra/x")).toBe("https://github.com/me/app/compare/main...hydra%2Fx?expand=1");
			expect(compareUrl("https://gitlab.com/g/app.git", "main", "hydra/x")).toContain("gitlab.com/g/app/-/merge_requests/new");
			expect(compareUrl("/some/local/path", "main", "hydra/x")).toBeUndefined();
		});
	});

	describe("subagents", () => {
		type Handler = (event: object, ctx?: object) => Promise<unknown>;
		/** Loads the gate pi-subagents would load into a child of `sessionId`, as that child. */
		async function childOf(sessionId: string) {
			const store = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents.required-child-extensions.v1")] as {
				bySession: Map<string, readonly { id: string; path: string; requireForAllRunners: boolean }[]>;
			};
			const [entry] = store.bySession.get(sessionId) ?? [];
			expect(entry).toMatchObject({ id: "hydra-gate", requireForAllRunners: true });
			const factory = (await import(entry!.path)).default as (pi: object) => void;
			const handlers = new Map<string, Handler>();
			factory({
				on: (name: string, handler: Handler) => handlers.set(name, handler),
				getAllTools: () => [{ name: "bash" }, { name: "read" }, { name: "write" }, { name: "lookup", annotations: { readOnlyHint: true } }],
			});
			let n = 0;
			return {
				entry: entry!,
				/** One tool call: the gate's answer, then (if it ran) `run` and the result notice. */
				async call(toolName: string, input: object, run?: () => void, signal?: AbortSignal) {
					const toolCallId = `c${++n}`;
					const reply = (await handlers.get("tool_call")!({ toolCallId, toolName, input }, { cwd, signal })) as { block: true; reason: string } | undefined;
					if (!reply) {
						run?.();
						await handlers.get("tool_result")!({ toolCallId });
					}
					return { toolCallId, reply };
				},
			};
		}

		const approvalFor = async (sessionId: string, toolCallId: string) => {
			for (let i = 0; i < 300; i++) {
				const found = eventsFor(sessionId).find((e) => e.type === "approvalRequest" && e.toolCallId === toolCallId);
				if (found) return found as Extract<HydraAgentEvent, { type: "approvalRequest" }>;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error("no approval request");
		};

		it("asks the parent session before a subagent's commands, and tracks what they change", async () => {
			await call({ method: "setPermissions", params: { mode: "ask" } });
			const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
			const child = await childOf(s.sessionId);

			// Read-only tools run without asking.
			expect((await child.call("read", { path: "x" })).reply).toBeUndefined();
			expect((await child.call("lookup", { q: "x" })).reply).toBeUndefined();

			const skipped = child.call("bash", { command: "printf x > skipped.txt" });
			const first = await approvalFor(s.sessionId, "subagent:c3");
			expect(first).toMatchObject({ toolName: "bash", command: "printf x > skipped.txt", subagent: true });
			await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: first.toolCallId, allow: false } });
			expect((await skipped).reply).toMatchObject({ block: true, reason: expect.stringContaining("skipped this command") });

			writeFileSync(join(cwd, "ran.txt"), "before\n");
			const ran = child.call("bash", { command: "printf after > ran.txt" }, () => writeFileSync(join(cwd, "ran.txt"), "after\n"));
			await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: (await approvalFor(s.sessionId, "subagent:c4")).toolCallId, allow: true } });
			expect((await ran).reply).toBeUndefined();
			const events = eventsFor(s.sessionId);
			expect(events.find((e) => e.type === "fileSnapshot" && e.toolCallId === "subagent:c4")).toMatchObject({ before: "before\n" });
			expect(events.some((e) => e.type === "subagentToolEnd" && e.toolCallId === "subagent:c4")).toBe(true);

			// Edits are snapshotted before they happen, like the parent's.
			writeFileSync(join(cwd, "edit.txt"), "old\n");
			expect((await child.call("write", { path: "edit.txt", content: "new\n" })).reply).toBeUndefined();
			expect(eventsFor(s.sessionId).find((e) => e.type === "fileSnapshot" && e.toolCallId === "subagent:c5")).toMatchObject({ before: "old\n" });
		});

		it("shows how each of a subagent's commands was reviewed in its transcript", async () => {
			await call({ method: "setPermissions", params: { mode: "ask" } });
			const s = await call<{ sessionId: string; sessionFile: string }>({ method: "createSession", params: { cwd, model: model() } });
			const child = await childOf(s.sessionId);
			const allowed = child.call("bash", { command: "true" });
			await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: (await approvalFor(s.sessionId, "subagent:c1")).toolCallId, allow: true } });
			await allowed;
			const skipped = child.call("bash", { command: "false" });
			await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: (await approvalFor(s.sessionId, "subagent:c2")).toolCallId, allow: false } });
			await skipped;

			// The child's session, as pi-subagents leaves it.
			const temp = mkdtempSync(join(tmpdir(), "hydra-runs-"));
			const childFile = join(temp, "child.jsonl");
			const toolCall = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
			writeFileSync(childFile, [
				{ type: "message", message: { role: "assistant", content: [toolCall("c1", "true"), toolCall("c2", "false"), toolCall("c3", "ls")] } },
			].map((e) => JSON.stringify(e)).join("\n") + "\n");
			mkdirSync(join(temp, "async-subagent-runs", "run-1"), { recursive: true });
			writeFileSync(join(temp, "async-subagent-runs", "run-1", "status.json"), JSON.stringify({ runId: "run-1", sessionId: s.sessionFile, state: "running", steps: [{ agent: "worker", status: "running", sessionFile: childFile }] }));
			process.env.PI_SUBAGENTS_TEMP_ROOT = temp;
			try {
				const { history } = await call<{ history: { toolCallId?: string; review?: unknown }[] }>({ method: "subagentTranscript", params: { sessionId: s.sessionId, runId: "run-1", step: 0 } });
				expect(history.map((h) => [h.toolCallId, h.review])).toEqual([
					["c1", { state: "allowed", by: "user" }],
					["c2", { state: "skipped", by: "user" }],
					["c3", undefined],
				]);
			} finally {
				delete process.env.PI_SUBAGENTS_TEMP_ROOT;
			}
		});

		it("blocks a subagent's edits in read-only mode", async () => {
			await call({ method: "setPermissions", params: { mode: "readOnly" } });
			const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
			const child = await childOf(s.sessionId);
			expect((await child.call("write", { path: "a.txt", content: "x" })).reply).toMatchObject({ block: true, reason: expect.stringContaining("Read-only") });
		});

		it("dismisses a subagent's question when it is stopped, and blocks it once the session is gone", async () => {
			await call({ method: "setPermissions", params: { mode: "ask" } });
			const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
			const child = await childOf(s.sessionId);
			const stop = new AbortController();
			const waiting = child.call("bash", { command: "true" }, undefined, stop.signal);
			await approvalFor(s.sessionId, "subagent:c1");
			stop.abort();
			expect((await waiting).reply).toMatchObject({ block: true });
			await waitForEvent(s.sessionId, "approvalDismiss");

			await call({ method: "disposeSession", params: { sessionId: s.sessionId } });
			expect(existsSync(child.entry.path)).toBe(false);
			expect((await child.call("bash", { command: "true" })).reply).toMatchObject({ block: true, reason: expect.stringContaining("closed") });
		});
	});

	it("declines a waiting command when the agent is stopped", async () => {
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf x > never.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run it" } });
		for (let i = 0; i < 300 && !eventsFor(s.sessionId).some((e) => e.type === "approvalRequest"); i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		await call({ method: "abort", params: { sessionId: s.sessionId } });
		await waitForEnd(s.sessionId);
		expect(existsSync(join(cwd, "never.txt"))).toBe(false);
	});

	it("opens pi's TUI on a running agent, and shows prompts from either view in both", async () => {
		process.env.PI_OFFLINE = "1"; // no fd/rg downloads
		faux.setResponses([fauxAssistantMessage("Answer for the agent view."), fauxAssistantMessage("Answer for the terminal.")]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		const { terminalId } = await call<{ terminalId: string }>({ method: "openTerminal", params: { sessionId: s.sessionId, cols: 100, rows: 30 } });
		const terminal = () => messages.flatMap((m) => ("event" in m && m.event === "terminal" && m.terminalId === terminalId ? [m.data] : []));
		const screen = () =>
			terminal()
				.flatMap((d) => (d.type === "output" ? [d.data] : []))
				.join("")
				.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?<>]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]/g, "");
		const waitFor = async (check: () => boolean, what: string) => {
			for (let i = 0; i < 500; i++) {
				if (check()) return;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error(`timed out waiting for ${what}:\n${screen().slice(-2000)}`);
		};
		const agentEnds = () => eventsFor(s.sessionId).filter((e) => e.type === "agentEnd").length;

		// A prompt from the agent view shows in the TUI too.
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "from the agent view" } });
		await waitFor(() => screen().includes("Answer for the agent view."), "the reply in the TUI");
		await waitFor(() => agentEnds() === 1, "the first run");

		// One typed in the TUI runs the same session and reaches the agent view.
		await waitFor(() => screen().includes("from the agent view"), "the prompt in the TUI");
		await call({ method: "terminalInput", params: { terminalId, data: "from the terminal" } });
		await new Promise((r) => setTimeout(r, 50));
		await call({ method: "terminalInput", params: { terminalId, data: "\r" } });
		await waitFor(() => agentEnds() === 2, "the run started in the TUI");
		const users = eventsFor(s.sessionId).filter((e) => e.type === "userMessage");
		expect(users).toEqual([{ type: "userMessage", text: "from the terminal" }]);
		expect(eventsFor(s.sessionId).flatMap((e) => (e.type === "textDelta" ? [e.delta] : [])).join("")).toContain("Answer for the terminal.");

		// Closing the view leaves the agent running in the agent view.
		await call({ method: "closeTerminal", params: { terminalId } });
		expect(terminal().at(-1)).toEqual({ type: "exit" });
		const listed = await call<{ agents: { sessionId: string }[] }>({ method: "listAgents" });
		expect(listed.agents.map((a) => a.sessionId)).toContain(s.sessionId);
	}, 20_000);

	it("asks for approvals in the terminal view too, where the first answer wins", async () => {
		process.env.PI_OFFLINE = "1";
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf y > ran.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		const { terminalId } = await call<{ terminalId: string }>({ method: "openTerminal", params: { sessionId: s.sessionId, cols: 100, rows: 30 } });
		const screen = () =>
			messages.flatMap((m) => ("event" in m && m.event === "terminal" && m.terminalId === terminalId && m.data.type === "output" ? [m.data.data] : [])).join("");
		for (let i = 0; i < 300 && !screen().includes("pi"); i++) await new Promise((r) => setTimeout(r, 10));
		await new Promise((r) => setTimeout(r, 200)); // let init() bind the extensions to the TUI
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run it" } });
		const request = await waitForEvent(s.sessionId, "approvalRequest");
		for (let i = 0; i < 300 && !screen().includes("Allow bash?"); i++) await new Promise((r) => setTimeout(r, 10));
		expect(screen()).toContain("Allow bash?");
		// Enter picks the first option, Allow; the agent view's card goes away.
		await call({ method: "terminalInput", params: { terminalId, data: "\r" } });
		await waitForEnd(s.sessionId);
		expect(eventsFor(s.sessionId)).toContainEqual({ type: "approvalDismiss", toolCallId: request.toolCallId });
		expect(readFileSync(join(cwd, "ran.txt"), "utf8")).toBe("y");
	});

	it("re-attaches to a running agent with its transcript and unanswered questions", async () => {
		await withExtensions(["bash"]);
		await call({ method: "setPermissions", params: { mode: "ask" } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf x > later.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "run it later" } });
		const request = await waitForEvent(s.sessionId, "approvalRequest");
		const attached = await call<{ busy: boolean; pending: HydraAgentEvent[]; history: { kind: string }[] }>({ method: "attachSession", params: { sessionId: s.sessionId } });
		expect(attached.busy).toBe(true);
		expect(attached.pending).toEqual([request]);
		expect(attached.history[0]).toMatchObject({ kind: "user", text: "run it later" });

		await call({ method: "answerApproval", params: { sessionId: s.sessionId, toolCallId: request.toolCallId, allow: true } });
		await waitForEnd(s.sessionId);
		const after = await call<{ busy: boolean; pending: HydraAgentEvent[] }>({ method: "attachSession", params: { sessionId: s.sessionId } });
		expect(after).toMatchObject({ busy: false, pending: [] });
		await call({ method: "disposeSession", params: { sessionId: s.sessionId } });
		await expect(call({ method: "attachSession", params: { sessionId: s.sessionId } })).rejects.toThrow("no longer running");
	});

	it("lists open agents across projects, and says when the list changes", async () => {
		faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
		const agentsEvents = () => messages.filter((m) => "event" in m && m.event === "agents").length;
		const before = agentsEvents();
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model() } });
		expect(agentsEvents()).toBe(before + 1);
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "say ok" } });
		await waitForEnd(s.sessionId);
		const { agents } = await call<{ agents: { sessionId: string; title: string; busy: boolean; waiting: number; cwd: string }[] }>({ method: "listAgents" });
		expect(agents).toContainEqual(expect.objectContaining({ sessionId: s.sessionId, title: "say ok", busy: false, waiting: 0, cwd }));
		const { projects } = await call<{ projects: { cwd: string; sessions: number }[] }>({ method: "listProjects" });
		expect(projects).toContainEqual(expect.objectContaining({ cwd }));
		await call({ method: "disposeSession", params: { sessionId: s.sessionId } });
		expect(agentsEvents()).toBe(before + 2);
		expect((await call<{ agents: unknown[] }>({ method: "listAgents" })).agents).toEqual([]);
	});

	it("sends editor context and pasted code to the model, but not to the transcript", async () => {
		let seen = "";
		faux.setResponses([
			(context) => {
				const last = context.messages.at(-1);
				seen = typeof last?.content === "string" ? last.content : (last?.content as { text?: string }[]).map((p) => p.text ?? "").join("");
				return fauxAssistantMessage("ok");
			},
		]);
		const s = await call<{ sessionId: string; sessionFile: string }>({ method: "createSession", params: { cwd, model: model() } });
		await call({
			method: "prompt",
			params: {
				sessionId: s.sessionId,
				text: "fix @src/a.ts:3-4 please",
				context: {
					references: [{ path: "src/a.ts", startLine: 3, endLine: 4, language: "typescript", text: "const a = 1;\nconst b = `x`;" }],
					editor: { file: "src/a.ts", language: "typescript", cursorLine: 4, visible: { startLine: 1, endLine: 40 }, openFiles: ["README.md"] },
				},
			},
		});
		await waitForEnd(s.sessionId);
		expect(seen).toContain("fix @src/a.ts:3-4 please");
		expect(seen).toContain("@src/a.ts:3-4\n```typescript\nconst a = 1;");
		expect(seen).toContain("Active file: src/a.ts (typescript), cursor on line 4");
		expect(seen).toContain("Other open tabs: README.md");

		await call({ method: "disposeSession", params: { sessionId: s.sessionId } });
		const reopened = await call<{ history: unknown[] }>({ method: "openSession", params: { sessionFile: s.sessionFile } });
		expect(reopened.history[0]).toEqual({ kind: "user", text: "fix @src/a.ts:3-4 please" });
		const { sessions } = await call<{ sessions: { firstMessage: string }[] }>({ method: "listSessions", params: { cwd } });
		expect(sessions[0]?.firstMessage).toBe("fix @src/a.ts:3-4 please");
	});

	it("completes a prompt outside any session", async () => {
		let system = "";
		faux.setResponses([
			(context) => {
				system = JSON.stringify(context);
				return fauxAssistantMessage([fauxThinking("hmm"), fauxText("return a + b;")]);
			},
		]);
		const res = await call<{ text: string; model: unknown }>({
			method: "complete",
			params: { model: model(), system: "You edit code.", prompt: "add a and b" },
		});
		expect(res).toEqual({ text: "return a + b;", model: model() });
		expect(system).toContain("You edit code.");
		await expect(call({ method: "complete", params: { model: { provider: "nope", id: "x" }, system: "", prompt: "" } })).rejects.toThrow(/Unknown model/);
	});

	it("cancels a running completion", async () => {
		faux.setResponses([fauxAssistantMessage("a long answer ".repeat(2000))]);
		const id = nextId++;
		const done = host.handle({ id, method: "complete", params: { requestId: "r1", model: model(), system: "", prompt: "go" } });
		await new Promise((r) => setTimeout(r, 5));
		await call({ method: "cancelComplete", params: { requestId: "r1" } });
		await done;
		const res = messages.find((m) => "id" in m && m.id === id);
		expect(res).toMatchObject({ ok: false, error: "Cancelled" });
	});

	it("rejects unknown models and sessions", async () => {
		await expect(call({ method: "abort", params: { sessionId: "missing" } })).rejects.toThrow(/No session/);
	});

	it("asks for an API key when no model is usable", async () => {
		const bare = new PiHost((m) => messages.push(m), { agentDir: join(cwd, ".agent3"), modelRuntime: testRuntime(), settingsManager: settings(), faux: false });
		await bare.handle({ id: 998, method: "createSession", params: { cwd, persist: false } });
		expect(messages.find((m) => "id" in m && m.id === 998)).toMatchObject({ ok: false, error: expect.stringMatching(/API key/) });
		await bare.dispose();
	});

	it("falls back from a model that no longer exists, and says so", async () => {
		const s = await call<{ model: unknown; notice?: string }>({
			method: "createSession",
			params: { cwd, model: { provider: "opencode-go", id: "retired-model" }, persist: false },
		});
		expect(s.model).toEqual(model());
		expect(s.notice).toMatch(/opencode-go\/retired-model isn't available.*Using/);
	});

	it("keeps an OpenCode model that has a key, and falls back within the provider", async () => {
		await call({ method: "setApiKey", params: { provider: "opencode-go", apiKey: "test" } });
		const kept = await call<{ model: unknown; notice?: string }>({
			method: "createSession",
			params: { cwd, model: { provider: "opencode-go", id: "glm-5.3-flash" }, persist: false },
		});
		expect(kept).toMatchObject({ model: { provider: "opencode-go", id: "glm-5.3-flash" } });
		expect(kept.notice).toBeUndefined();
		const moved = await call<{ model: { provider: string }; notice?: string }>({
			method: "createSession",
			params: { cwd, model: { provider: "opencode-go", id: "retired-model" }, persist: false },
		});
		expect(moved.model.provider).toBe("opencode-go");
	});

	it("doesn't retry an error that needs credits", async () => {
		await host.dispose();
		const runtime = await testRuntime();
		runtime.registerNativeProvider(faux.provider);
		host = new PiHost((m) => messages.push(m), {
			agentDir: join(cwd, ".agent"),
			modelRuntime: runtime,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 3, baseDelayMs: 50 } }),
			resourceLoader: emptyLoader,
			tools: ["read"],
			faux: false,
		});
		await call({ method: "setApiKey", params: { provider: faux.models[0].provider, apiKey: "test" } });
		const error = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for this model.","details":{"error_code":"credits_required"}}}';
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: error }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit" }),
			fauxAssistantMessage("retried"),
		]);
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "hi" } });
		await waitForEnd(s.sessionId);
		// pi schedules a retry just after the run ends.
		await new Promise((r) => setTimeout(r, 300));
		const events = eventsFor(s.sessionId);
		expect(events.some((e) => e.type === "retry")).toBe(false);
		expect(events.some((e) => e.type === "textDelta" && e.delta.includes("retried"))).toBe(false);
	});

	it("switches the model of a running session", async () => {
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, model: model(), persist: false } });
		await call({ method: "setApiKey", params: { provider: "anthropic", apiKey: "sk-test" } });
		const target = (await call<{ models: { provider: string; id: string }[] }>({ method: "listModels", params: { onlyWithKeys: true } })).models.find((m) => m.provider === "anthropic")!;
		const info = await call<{ model: unknown }>({ method: "setModel", params: { sessionId: s.sessionId, model: { provider: target.provider, id: target.id } } });
		expect(info.model).toEqual({ provider: target.provider, id: target.id });
		await expect(call({ method: "setModel", params: { sessionId: s.sessionId, model: { provider: "nope", id: "x" } } })).rejects.toThrow(/Unknown model/);
	});

	it("lists saved sessions and reopens one with its transcript", async () => {
		writeFileSync(join(cwd, "notes.txt"), "hello from disk");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("It says hello.")),
		]);
		const s = await call<{ sessionId: string; sessionFile: string }>({ method: "createSession", params: { cwd, model: model() } });
		expect(s.sessionFile.startsWith(join(cwd, ".agent", "sessions"))).toBe(true);
		await call({ method: "prompt", params: { sessionId: s.sessionId, text: "read notes.txt" } });
		await waitForEnd(s.sessionId);
		await call({ method: "createSession", params: { cwd, model: model() } }); // empty: not listed

		const { sessions } = await call<{ sessions: { sessionFile: string; firstMessage: string; open: boolean }[] }>({ method: "listSessions", params: { cwd } });
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({ sessionFile: s.sessionFile, firstMessage: "read notes.txt", open: true });

		// Already open: the same session comes back.
		const same = await call<{ sessionId: string }>({ method: "openSession", params: { sessionFile: s.sessionFile } });
		expect(same.sessionId).toBe(s.sessionId);

		// After closing it, it is resumed from the file.
		await call({ method: "disposeSession", params: { sessionId: s.sessionId } });
		const resumed = await call<{ sessionId: string; model: unknown; history: unknown[] }>({ method: "openSession", params: { sessionFile: s.sessionFile } });
		expect(resumed.sessionId).toBe(s.sessionId);
		expect(resumed.model).toEqual(model());
		expect(resumed.history).toEqual([
			{ kind: "user", text: "read notes.txt" },
			{ kind: "tool", toolCallId: expect.any(String), toolName: "read", args: { path: "notes.txt" }, isError: false },
			{ kind: "assistant", text: "It says hello." },
		]);
		await expect(call({ method: "openSession", params: { sessionFile: join(cwd, "notes.txt") } })).rejects.toThrow(/Not a pi session/);
	});

	it("uses the build-time OpenCode snapshot and shows its models only with a key", async () => {
		const all: HostMessage[] = [];
		const runtime = await testRuntime();
		const snap = new PiHost((m) => all.push(m), {
			agentDir: join(cwd, ".agent2"),
			modelRuntime: runtime,
			faux: false,
			openCodeModels: {
				fetchedAt: "2026-01-01T00:00:00Z",
				providers: { "opencode-go": [{ id: "glm-9", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} } }] },
			},
		});
		const models = async (onlyWithKeys: boolean) => {
			const id = nextId++;
			await snap.handle({ id, method: "listModels", params: { onlyWithKeys } });
			const res = all.find((m) => "id" in m && m.id === id) as { result: { models: { provider: string; id: string }[] } };
			return res.result.models.filter((m) => m.provider === "opencode-go").map((m) => m.id);
		};
		expect(await models(false)).toEqual(["glm-9"]);
		expect(await models(true)).toEqual([]);
		await runtime.setRuntimeApiKey("opencode-go", "k");
		expect(await models(true)).toEqual(["glm-9"]);
		// No Zen data in the snapshot, so pi's built-in Zen list stays.
		expect(runtime.getModels("opencode").length).toBeGreaterThan(0);
		await snap.dispose();
	});

	it("lists providers with where their key comes from", async () => {
		const before = await call<{ providers: { provider: string; auth: string }[] }>({ method: "listProviders" });
		const anthropic = before.providers.find((p) => p.provider === "anthropic");
		expect(anthropic).toBeDefined();
		expect(anthropic?.auth).not.toBe("hydra");

		await call({ method: "setApiKey", params: { provider: "anthropic", apiKey: "sk-test" } });
		const after = await call<{ providers: { provider: string; auth: string; name: string }[] }>({ method: "listProviders" });
		expect(after.providers.find((p) => p.provider === "anthropic")).toMatchObject({ auth: "hydra", name: expect.any(String) });
	});

	it("hides GitHub Copilot unless it is already signed in", async () => {
		const ids = async () => ({
			providers: (await call<{ providers: { provider: string }[] }>({ method: "listProviders" })).providers.map((p) => p.provider),
			models: (await call<{ models: { provider: string }[] }>({ method: "listModels" })).models.map((m) => m.provider),
		});
		const hidden = await ids();
		expect(hidden.providers).not.toContain("github-copilot");
		expect(hidden.models).not.toContain("github-copilot");

		await call({ method: "setApiKey", params: { provider: "github-copilot", apiKey: "gho-test" } });
		const shown = await ids();
		expect(shown.providers).toContain("github-copilot");
		expect(shown.models).toContain("github-copilot");
	});

	it("installs, lists and removes a local package with progress events", async () => {
		const pkg = join(cwd, "my-pkg");
		mkdirSync(join(pkg, "extensions"), { recursive: true });
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "my-pkg", version: "1.0.0", keywords: ["pi-package"] }));
		writeFileSync(join(pkg, "extensions", "hello.ts"), "export default function () {}\n");

		await call({ method: "installPackage", params: { source: pkg, scope: "user", cwd } });
		const settings = JSON.parse(readFileSync(join(cwd, ".agent", "settings.json"), "utf8"));
		expect(JSON.stringify(settings.packages)).toContain("my-pkg");

		const listed = await call<{ packages: { source: string; scope: string }[] }>({ method: "listPackages", params: { cwd } });
		expect(listed.packages).toHaveLength(1);
		expect(listed.packages[0]).toMatchObject({ scope: "user" });
		expect(messages.some((m) => "event" in m && m.event === "package")).toBe(true);

		const removed = await call<{ removed: boolean }>({
			method: "removePackage",
			params: { source: listed.packages[0].source, scope: "user", cwd },
		});
		expect(removed.removed).toBe(true);
		const empty = await call<{ packages: unknown[] }>({ method: "listPackages", params: { cwd } });
		expect(empty.packages).toHaveLength(0);
	});

	it("searches npm for pi packages", async () => {
		let requested = "";
		const searchHost = new PiHost((m) => messages.push(m), {
			agentDir: join(cwd, ".agent"),
			modelRuntime: testRuntime(),
			faux: false,
			fetch: (async (url: string) => {
				requested = url;
				return new Response(
					JSON.stringify({
						objects: [{ package: { name: "pi-foo", version: "1.2.3", description: "Foo", links: { npm: "https://npm/pi-foo" } } }],
					}),
				);
			}) as typeof fetch,
		});
		await searchHost.handle({ id: 999, method: "searchPackages", params: { query: "foo" } });
		const res = messages.find((m) => "id" in m && m.id === 999);
		expect(res).toMatchObject({ ok: true, result: { results: [{ name: "pi-foo", version: "1.2.3", url: "https://npm/pi-foo" }] } });
		expect(decodeURIComponent(requested)).toContain("keywords:pi-package foo");
	});

	describe("subscription login", () => {
		let credentials: InMemoryCredentialStore;
		let loginHost: PiHost;

		beforeEach(async () => {
			credentials = new InMemoryCredentialStore();
			const runtime = await testRuntime(credentials);
			runtime.registerNativeProvider({
				...faux.provider,
				id: "test-oauth",
				name: "Test",
				getModels: () => [],
				auth: {
					oauth: {
						name: "Test (Subscription)",
						async login(interaction) {
							interaction.notify({ type: "auth_url", url: "https://example.test/authorize", instructions: "Sign in" });
							const pasted = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
							const team = await interaction.prompt({ type: "text", message: "Team?" });
							interaction.notify({ type: "progress", message: "Exchanging code" });
							return { type: "oauth", access: `${pasted}:${team}`, refresh: "r", expires: Date.now() + 60_000 };
						},
						async refresh(c) {
							return c;
						},
						async toAuth(c) {
							return { apiKey: c.access };
						},
					},
				},
			} as never);
			loginHost = new PiHost((m) => messages.push(m), { agentDir: join(cwd, ".agent"), modelRuntime: runtime, faux: false });
		});

		afterEach(async () => {
			await loginHost.dispose();
		});

		function loginEvents(loginId: string): LoginEvent[] {
			return messages.flatMap((m) => ("event" in m && m.event === "login" && m.loginId === loginId ? [m.data] : []));
		}

		async function waitFor(loginId: string, type: LoginEvent["type"]): Promise<LoginEvent> {
			for (let i = 0; i < 200; i++) {
				const e = loginEvents(loginId).find((x) => x.type === type);
				if (e) return e;
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error(`no ${type} event`);
		}

		async function hostCall<R>(req: Omit<HostRequest, "id">): Promise<R> {
			const id = nextId++;
			await loginHost.handle({ ...req, id } as HostRequest);
			const res = messages.find((m) => "id" in m && m.id === id);
			if (!res || !("ok" in res)) throw new Error("no response");
			if (!res.ok) throw new Error(res.error);
			return res.result as R;
		}

		it("relays each step and stores the credentials", async () => {
			const { loginId } = await hostCall<{ loginId: string }>({ method: "startLogin", params: { provider: "test-oauth" } });
			const auth = await waitFor(loginId, "auth");
			expect(auth).toMatchObject({ url: "https://example.test/authorize", instructions: "Sign in", promptId: expect.any(String) });
			expect(loginEvents(loginId).filter((e) => e.type === "auth")).toHaveLength(1);

			await hostCall({ method: "answerLogin", params: { loginId, promptId: (auth as { promptId: string }).promptId, value: "code123" } });
			const prompt = await waitFor(loginId, "prompt");
			await hostCall({ method: "answerLogin", params: { loginId, promptId: (prompt as { promptId: string }).promptId, value: "core" } });
			await waitFor(loginId, "done");

			expect(loginEvents(loginId).some((e) => e.type === "progress")).toBe(true);
			expect(await credentials.read("test-oauth")).toMatchObject({ type: "oauth", access: "code123:core" });
		});

		it("cancels a login that waits for the user", async () => {
			const { loginId } = await hostCall<{ loginId: string }>({ method: "startLogin", params: { provider: "test-oauth" } });
			await waitFor(loginId, "auth");
			await hostCall({ method: "cancelLogin", params: { loginId } });
			await waitFor(loginId, "cancelled");
			expect(await credentials.read("test-oauth")).toBeUndefined();
		});

		it("refuses providers without a subscription login", async () => {
			await expect(hostCall({ method: "startLogin", params: { provider: "nope" } })).rejects.toThrow(/no subscription login/);
		});

		it("marks providers that support a subscription login", async () => {
			const { providers } = await hostCall<{ providers: { provider: string; login?: string }[] }>({ method: "listProviders" });
			expect(providers.find((p) => p.provider === "anthropic")?.login).toBeTruthy();
		});
	});
});

describe("faux provider (HYDRA_PI_FAUX)", () => {
	let host: PiHost;
	let messages: HostMessage[];
	let cwd: string;
	let nextId = 1;

	function makeHost(faux: boolean, tools = ["read"]) {
		return new PiHost((m) => messages.push(m), {
			agentDir: join(cwd, ".agent"),
			modelRuntime: testRuntime(),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
			resourceLoader: emptyLoader,
			tools,
			faux,
		});
	}

	beforeEach(() => {
		messages = [];
		cwd = mkdtempSync(join(tmpdir(), "hydra-pi-faux-"));
		host = makeHost(true);
	});

	afterEach(async () => {
		await host.dispose();
	});

	async function call<R>(req: Omit<HostRequest, "id">): Promise<R> {
		const id = nextId++;
		await host.handle({ ...req, id } as HostRequest);
		const res = messages.find((m) => "id" in m && m.id === id);
		if (!res || !("ok" in res)) throw new Error("no response");
		if (!res.ok) throw new Error(res.error);
		return res.result as R;
	}

	async function run(text: string): Promise<HydraAgentEvent[]> {
		const s = await call<{ sessionId: string }>({ method: "createSession", params: { cwd, persist: false } });
		await call({ method: "prompt", params: { sessionId: s.sessionId, text } });
		const events = () =>
			messages.flatMap((m) => ("event" in m && m.event === "session" && m.sessionId === s.sessionId ? [m.data] : []));
		for (let i = 0; i < 500 && !events().some((e) => e.type === "agentEnd"); i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		return events();
	}

	const answer = (events: HydraAgentEvent[]) =>
		events.flatMap((e) => (e.type === "textDelta" ? [e.delta] : [])).join("");

	it("counts as a signed-in provider, with no key", async () => {
		const { models } = await call<{ models: { provider: string; id: string; name: string }[] }>({
			method: "listModels",
			params: { onlyWithKeys: true },
		});
		expect(models).toContainEqual(expect.objectContaining({ provider: "hydra-faux", id: "faux-1" }));
		const { providers } = await call<{ providers: { provider: string; name: string }[] }>({ method: "listProviders" });
		expect(providers.find((p) => p.provider === "hydra-faux")).toMatchObject({
			name: "Faux (test)",
			auth: "config",
			detail: "HYDRA_PI_FAUX",
		});
	});

	it("thinks, reads the file the prompt mentions, then answers", async () => {
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo-pkg", description: "A demo." }, null, 2));
		const events = await run("Read package.json and tell me what this package is.");
		expect(events.some((e) => e.type === "thinkingDelta")).toBe(true);
		expect(events.find((e) => e.type === "toolStart")).toMatchObject({ toolName: "read", args: { path: "package.json" } });
		expect(events.find((e) => e.type === "toolEnd")).toMatchObject({ isError: false });
		expect(answer(events)).toContain("demo-pkg");
		expect(events.at(-1)).toEqual({ type: "agentEnd" });
	});

	it("faux-edit reads a file, then edits two lines of it", async () => {
		await host.dispose();
		host = makeHost(true, ["read", "edit"]);
		const file = join(cwd, "code.ts");
		writeFileSync(file, "const a = 1;\n\nfunction f() {\n\treturn a;\n}\n");
		const events = await run(`faux-edit ${file}`);
		expect(events.filter((e) => e.type === "toolStart").map((e) => (e as { toolName: string }).toolName)).toEqual(["read", "edit"]);
		expect(readFileSync(file, "utf8")).toBe("const a = 1; // faux edit\n\nfunction f() {\n\t// added by faux\n\treturn a;\n}\n");
		expect(answer(events)).toContain("ready for review");
	});

	it("faux-shell appends a line with a shell command", async () => {
		await host.dispose();
		host = makeHost(true, ["bash"]);
		const file = join(cwd, "code.ts");
		writeFileSync(file, "const a = 1;\n");
		const events = await run(`faux-shell ${file}`);
		expect(events.find((e) => e.type === "toolStart")).toMatchObject({ toolName: "bash" });
		expect(readFileSync(file, "utf8")).toBe("const a = 1;\n// shell edit\n");
		expect(answer(events)).toContain("ready for review");
	});

	it("answers directly when no file is mentioned, and reports unreadable files", async () => {
		expect(answer(await run("hello there"))).toContain("faux test provider");
		expect(answer(await run("open missing.txt"))).toMatch(/couldn't read/);
	});

	it("answers inline edits and autocomplete requests", async () => {
		const edit = await call<{ text: string }>({
			method: "complete",
			params: { system: "", prompt: "<instruction>add a comment</instruction>\n<selection>\n  let x = 1;\n</selection>" },
		});
		expect(edit.text).toBe("  // faux edit: add a comment\n  let x = 1;");
		const tab = await call<{ text: string }>({ method: "complete", params: { system: "", prompt: "foo(<|cursor|>)" } });
		expect(tab.text).toBe("/* faux completion */");
		const region = (code: string) => `<|region_start|>\n${code}<|region_end|>`;
		const typed = await call<{ text: string }>({ method: "complete", params: { system: "", prompt: region("a(<|cursor|>)\n") } });
		expect(typed.text).toBe(region("a(/* faux completion */)\n"));
		const renamed = await call<{ text: string }>({ method: "complete", params: { system: "", prompt: region("x<|cursor|>\nFAUX_NEXT_EDIT()\n") } });
		expect(renamed.text).toBe(region("x\nfauxNextEdit()\n"));
	});

	it("stops reading the answer early", async () => {
		const first = await call<{ text: string }>({ method: "complete", params: { system: "", prompt: "<|region_start|>\na<|cursor|>\nb\n<|region_end|>", stopAfter: "<|region_end|>" } });
		expect(first.text.endsWith("<|region_end|>")).toBe(true);
		const lines = await call<{ text: string }>({
			method: "complete",
			params: { system: "", prompt: "<instruction>x</instruction>\n<selection>\na\nb\nc\n</selection>", maxLines: 2 },
		});
		expect(lines.text).toBe("// faux edit: x\na");
	});

	it("is off unless asked for", async () => {
		await host.dispose();
		host = makeHost(false);
		const { providers } = await call<{ providers: { provider: string }[] }>({ method: "listProviders" });
		expect(providers.some((p) => p.provider === "hydra-faux")).toBe(false);
	});
});
