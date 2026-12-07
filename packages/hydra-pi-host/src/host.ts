import type { AuthEvent, AuthInteraction, AuthPrompt, Model } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { applyOpenCodeSnapshot, type OpenCodeSnapshot } from "./opencodeModels.js";
import { OPENCODE_SNAPSHOT } from "./opencodeModels.generated.js";
import { prepareChildRuntime } from "./childRuntime.js";
import { stripContext, withContext } from "./context.js";
import { registerAskUser } from "./askUser.js";
import type { ChildCallReply, ChildCallRequest, ChildResultNotice } from "./childGate.js";
import { ChildGateServer } from "./childGateHost.js";
import { enableFaux, FAUX_PROVIDER, type FauxHandle, isFauxEnabled, registerFauxTools } from "./faux.js";
import { completeFim, supportsFim } from "./fim.js";
import { applyExtensionDefaults, describeHarness, recordRequests, requestInfo, saveDefaultTools } from "./harness.js";
import { TerminalView } from "./terminal.js";
import { createUIContext, type UiQuestion } from "./ui.js";
import {
	describeToolCall,
	EDIT_TOOLS,
	isAllowedCommand,
	isAllowedTool,
	isGatedTool,
	parseReview,
	REVIEW_SYSTEM,
	reviewPrompt,
	SHELL_TOOLS,
} from "./permissions.js";
import { ShadowRepo } from "./shadow.js";
import { readableError } from "./errors.js";
import { billedCost, type ChildCharge, type OpenSpend, SavedSpend, subagentCost, withBackground } from "./spend.js";
import { type ActiveSubagentRun, requestSubagentStop, SubagentRuns, sessionMessages } from "./subagents.js";
import { registerWorktreeTools } from "./worktreeTools.js";
import { git, isInside, Worktrees } from "./worktrees.js";
import {
	type AgentSession,
	type AgentSessionEvent,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultPackageManager,
	DefaultResourceLoader,
	type EventBus,
	type ExtensionAPI,
	type ExtensionUIContext,
	type InlineExtension,
	getAgentDir,
	ModelRuntime,
	readStoredCredential,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import {
	type HostMessage,
	type HostParams,
	type HostRequest,
	type HostResults,
	type HistoryItem,
	type HydraAgentEvent,
	type SpendLimits,
	type LoginEvent,
	type ModelInfo,
	type ModelRef,
	type PackageInfo,
	type LiveSession,
	type OpenedSession,
	type SavedProject,
	type PackageProgress,
	type PackageScope,
	type PackageSearchResult,
	type PromptContext,
	type ProviderInfo,
	type ProviderRequestInfo,
	PROTOCOL_VERSION,
	type SavedSession,
	type SessionInfo,
	type SessionUsage,
	type ToolReview,
	type WorktreeInfo,
} from "./protocol.js";

export interface PiHostOptions {
	agentDir?: string;
	/**
	 * Models and credentials. Defaults to pi's auth.json and models.json in the
	 * agent dir, so logins made with the pi CLI work here too, and no network:
	 * model lists come from pi's catalog plus the build-time OpenCode snapshot.
	 * Keys from Hydra arrive with `setApiKey` and stay in memory.
	 */
	modelRuntime?: ModelRuntime | Promise<ModelRuntime>;
	settingsManager?: SettingsManager;
	/**
	 * Override resource discovery (tests use an empty loader). Undefined = pi's
	 * DefaultResourceLoader. A loader that leaves out `extensions` loses Hydra's
	 * own (edit snapshots for change review).
	 */
	resourceLoader?: (cwd: string, extensions: InlineExtension[]) => ResourceLoader | Promise<ResourceLoader> | undefined;
	/** Extra model lookup, tried after the runtime (tests register a faux provider here). */
	resolveModel?: (ref: ModelRef) => Model<any> | undefined;
	/** Restrict tools for every session. Undefined = pi's defaults. */
	tools?: string[];
	/** Package search; defaults to the npm registry. Tests stub it. */
	fetch?: typeof fetch;
	/** Register the fake "Faux (test)" provider. Defaults to `HYDRA_PI_FAUX=1`. */
	faux?: boolean;
	/** Where agents' git worktrees go. Defaults to $HYDRA_WORKTREE_ROOT, else ~/.hydra/worktrees. */
	worktreeRoot?: string;
	/** OpenCode Zen/Go models to use instead of pi's built-in lists. Defaults to the build-time snapshot; `false` keeps pi's. */
	openCodeModels?: OpenCodeSnapshot | false;
	/** Put a `node` shim on PATH and name the pi package for extensions' child processes (see childRuntime.ts). Default true. */
	childRuntime?: boolean;
	/** Save keys from `setApiKey` to auth.json too, for other pi processes. Default true. */
	storeApiKeys?: boolean;
}

type Send = (message: HostMessage) => void;

type OpenAgent = {
	session: AgentSession;
	unsubscribe: () => void;
	gate?: { dispose(): void };
	stopSubagent(run: ActiveSubagentRun): Promise<boolean>;
};

// Child usage is persisted after model replies. The parent need not be streaming or attached to a view.
const BACKGROUND_SPEND_POLL_MS = 1_000;

/** Providers Hydra does not offer: GitHub Copilot is the editor Hydra replaces. */
const HIDDEN_PROVIDERS = new Set(["github-copilot"]);

/**
 * Owns pi sessions for one workbench window. Transport-agnostic: feed it
 * requests with `handle`, and it calls `send` with responses and events.
 */
export class PiHost {
	private readonly agentDir: string;
	private readonly runtime: Promise<ModelRuntime>;
	private readonly sessions = new Map<string, OpenAgent>();
	private readonly subagentRuns = new SubagentRuns();
	/** Gates the tool calls of every session's subagents (see childGate.ts). */
	private readonly childGate: ChildGateServer;
	/** Subagent calls whose changes are being tracked: the workspace before, or undefined for an edit-tool call. */
	/** How each subagent tool call was decided, by session id and the child's tool call id. */
	private readonly childReviews = new Map<string, Map<string, ToolReview>>();
	private readonly childCalls = new Map<string, { sessionId: string; before?: Promise<string | undefined>; shadow?: ShadowRepo }>();
	private readonly logins = new Map<string, Login>();
	/** Running `complete` requests by requestId, so `cancelComplete` can stop them. */
	private readonly completions = new Map<string, AbortController>();
	/**
	 * The session id for `complete` requests. Some providers need one (OpenCode
	 * refuses requests without its session header); others use it to cache the
	 * prompt prefix, which autocomplete repeats on every keystroke.
	 */
	private readonly completionSessionId = `hydra-complete-${randomUUID()}`;
	private faux?: FauxHandle;
	/** Workspace snapshots, to see what shell commands changed. One per workspace folder. */
	private readonly shadows = new Map<string, ShadowRepo>();
	private readonly worktrees: Worktrees;
	/** What the agent may do without asking (`setPermissions`). */
	private permissions: HostParams<"setPermissions"> = { mode: "full" };
	/** Shell commands waiting for `answerApproval`, by session id and tool call id. */
	private readonly approvals = new Map<string, { sessionId: string; resolve: (allow: boolean) => void; event: HydraAgentEvent; seq: number }>();
	/** Package questions (`ctx.ui`) waiting for `answerUi`, by request id. */
	/** Each session's agent-view UI context, which its extensions get back when a terminal view closes. */
	private readonly agentViewUis = new Map<string, ExtensionUIContext>();
	/** Prompts the agent view sent and pi has not started yet; any other user message came from the terminal view. */
	private readonly sentPrompts = new Map<string, string[]>();
	/** The open terminal view (pi's TUI on one session); one at a time. */
	private terminal?: { terminalId: string; sessionId: string; view: TerminalView };
	private readonly uiRequests = new Map<string, { sessionId: string; resolve: (value: unknown) => void; event: HydraAgentEvent; seq: number }>();
	/** Orders pending questions across both maps, for `attachSession`. */
	private questionSeq = 0;
	/** Each agent's last model request, for the prompt inspector (see harness.ts). */
	private readonly lastRequests = new Map<string, { payload: unknown; model: ModelRef | undefined; at: Date; shown?: ProviderRequestInfo }>();
	/** Tools the user switched off per agent; a reload would switch them back on. */
	private readonly disabledTools = new Map<string, Set<string>>();
	/** `setSpendLimits`. */
	private spendLimits: SpendLimits = {};
	/** Extra dollars per agent from `allowMoreSpend`. */
	private readonly extraAllowance = new Map<string, number>();
	/** Agents stopped for going over a limit, so it is said once per run. */
	private readonly spendStopped = new Set<string>();
	private backgroundSpendTimer?: ReturnType<typeof setInterval>;
	private checkingBackgroundSpend = false;
	private disposing = false;
	/** Suppress duplicate accepted stops and repeat warnings while the run is still active. */
	private readonly backgroundStopStatus = new Map<string, "accepted" | "failed">();
	private savedSpendReader: SavedSpend | undefined;
	private get savedSpend(): SavedSpend {
		return (this.savedSpendReader ??= new SavedSpend(join(this.agentDir, "sessions")));
	}

	constructor(
		private readonly send: Send,
		private readonly options: PiHostOptions = {},
	) {
		this.worktrees = new Worktrees(options.worktreeRoot ?? process.env.HYDRA_WORKTREE_ROOT ?? join(homedir(), ".hydra", "worktrees"));
		this.childGate = new ChildGateServer(join(options.agentDir ?? getAgentDir(), "hydra", "child-gate"), {
			call: (request, signal) => this.childCall(request, signal),
			result: (notice) => this.childResult(notice),
		});
		this.agentDir = options.agentDir ?? getAgentDir();
		if (options.childRuntime !== false) prepareChildRuntime({ binDir: join(this.agentDir, "hydra", "bin") });
		const runtime =
			options.modelRuntime ??
			ModelRuntime.create({
				authPath: join(this.agentDir, "auth.json"),
				modelsPath: join(this.agentDir, "models.json"),
				modelsStorePath: join(this.agentDir, "models-store.json"),
				allowModelNetwork: false,
			});
		this.runtime = Promise.resolve(runtime).then(async (rt) => {
			if (options.faux ?? isFauxEnabled()) this.faux = enableFaux(rt);
			if (options.openCodeModels !== false) applyOpenCodeSnapshot(rt, options.openCodeModels ?? OPENCODE_SNAPSHOT);
			// Registering starts an availability check in the background; wait for
			// one so the first listModels already counts these providers.
			if (this.faux || options.openCodeModels !== false) await rt.refresh({ allowNetwork: false });
			return rt;
		});
		// Surface a broken runtime on the first request, not as an unhandled rejection.
		this.runtime.catch(() => undefined);
	}

	async handle(request: HostRequest): Promise<void> {
		try {
			const result = await this.dispatch(request);
			this.send({ id: request.id, ok: true, result });
		} catch (err) {
			this.send({ id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	}

	async dispose(): Promise<void> {
		this.disposing = true;
		this.updateBackgroundSpendTimer();
		for (const login of this.logins.values()) login.cancel();
		for (const abort of this.completions.values()) abort.abort();
		for (const id of [...this.sessions.keys()]) {
			await this.disposeSession(id);
		}
		this.faux?.dispose();
		await this.childGate.dispose();
	}

	/**
	 * Keys set in the editor also go to pi's auth.json, where every other pi reads them:
	 * subagent workers, `pi` in a terminal, a host started before the editor hands keys over.
	 * A provider signed in with OAuth there keeps its login.
	 */
	private async storeApiKey(runtime: ModelRuntime, provider: string, apiKey: string | undefined): Promise<void> {
		if (this.options.storeApiKeys === false) return;
		const stored = readStoredCredential(provider, join(this.agentDir, "auth.json"));
		if (stored && stored.type !== "api_key") return;
		try {
			if (!apiKey) {
				if (stored) await runtime.logout(provider);
				return;
			}
			if (stored?.key === apiKey || !runtime.getProvider(provider)?.auth.apiKey?.login) return;
			await runtime.login(provider, "api_key", {
				prompt: async (prompt) => {
					if (prompt.type !== "secret") throw new Error(`unexpected ${prompt.type} prompt`);
					return apiKey;
				},
				notify: () => {},
			});
		} catch (err) {
			// The key still works in this host; only other pi processes miss it.
			process.stderr.write(`hydra-pi-host: could not save the ${provider} key to auth.json: ${readableError(err instanceof Error ? err.message : String(err))}\n`);
		}
	}

	private async dispatch(request: HostRequest): Promise<HostResults[HostRequest["method"]]> {
		switch (request.method) {
			case "hello":
				return { protocol: PROTOCOL_VERSION, piVersion: VERSION, agentDir: this.agentDir };

			case "setApiKey": {
				const { provider, apiKey } = request.params;
				const runtime = await this.runtime;
				if (apiKey) {
					await runtime.setRuntimeApiKey(provider, apiKey);
				} else {
					await runtime.removeRuntimeApiKey(provider);
				}
				await this.storeApiKey(runtime, provider, apiKey ?? undefined);
				return {};
			}

			case "listModels": {
				const runtime = await this.runtime;
				const models = request.params?.onlyWithKeys ? await this.available(runtime) : runtime.getModels();
				return { models: models.filter((m) => !this.isHidden(runtime, m.provider)).map(toModelInfo) };
			}

			case "createSession":
				return this.createSession(request.params);

			case "setModel":
				return this.setModel(request.params);

			case "subagentRuns": {
				const file = this.get(request.params.sessionId).sessionFile;
				return { runs: file ? await this.subagentRuns.list(file) : [] };
			}
			case "subagentTranscript": {
				const { sessionId, runId, step } = request.params;
				const file = this.get(sessionId).sessionFile;
				const child = file && (await this.subagentRuns.childSession(file, runId, step));
				if (!child) return { history: [] };
				const reviews = this.childReviews.get(sessionId);
				const history = toHistory(await sessionMessages(child));
				return { history: reviews ? history.map((item) => (item.kind === "tool" && reviews.has(item.toolCallId) ? { ...item, review: reviews.get(item.toolCallId) } : item)) : history };
			}
			case "listSessions":
				return { sessions: await this.listSessions(request.params.cwd) };
			case "listAgents":
				return { agents: [...this.sessions.values()].map((e) => this.liveSession(e.session)) };
			case "listProjects":
				return { projects: await this.listProjects() };
			case "projectSpend":
				return this.projectSpend();
			case "gitInfo":
				return this.gitInfo(request.params.cwd);
			case "listWorktrees":
				return { worktrees: this.worktrees.list(request.params.project) };
			case "worktreeStatus":
				return this.worktrees.status(request.params.path);
			case "harness":
				return describeHarness(this.get(request.params.sessionId), this.agentDir, this.lastRequests.has(request.params.sessionId));
			case "setTools": {
				const session = this.get(request.params.sessionId);
				const active = new Set(request.params.active);
				this.disabledTools.set(session.sessionId, new Set(session.getAllTools().map((t) => t.name).filter((n) => !active.has(n))));
				session.setActiveToolsByName(request.params.active);
				this.send({ event: "session", sessionId: session.sessionId, data: { type: "harnessChanged" } });
				return describeHarness(session, this.agentDir, this.lastRequests.has(session.sessionId));
			}
			case "reloadHarness": {
				const session = this.get(request.params.sessionId);
				await session.reload();
				const disabled = this.disabledTools.get(session.sessionId);
				if (disabled?.size) session.setActiveToolsByName(session.getActiveToolNames().filter((n) => !disabled.has(n)));
				this.send({ event: "session", sessionId: session.sessionId, data: { type: "harnessChanged" } });
				return describeHarness(session, this.agentDir, this.lastRequests.has(session.sessionId));
			}
			case "saveDefaultTools": {
				const session = this.get(request.params.sessionId);
				await saveDefaultTools(session, request.params.scope);
				this.send({ event: "session", sessionId: session.sessionId, data: { type: "harnessChanged" } });
				return describeHarness(session, this.agentDir, this.lastRequests.has(session.sessionId));
			}
			case "usage":
				return this.usage(this.get(request.params.sessionId));
			case "compact": {
				const result = await this.get(request.params.sessionId).compact(request.params.instructions?.trim() || undefined);
				return {
					tokensBefore: result.tokensBefore,
					...(result.estimatedTokensAfter !== undefined ? { tokensAfter: result.estimatedTokensAfter } : {}),
				};
			}
			case "setAutoCompaction":
				this.get(request.params.sessionId).setAutoCompactionEnabled(request.params.enabled);
				return {};
			case "lastRequest": {
				this.get(request.params.sessionId);
				const last = this.lastRequests.get(request.params.sessionId);
				if (!last) return {};
				// Formatted once per request: the inspector asks again after every event.
				last.shown ??= requestInfo(last.payload, last.model, last.at);
				return { request: last.shown };
			}
			case "finishWorktree":
				return this.finishWorktree(request.params);

			case "openSession":
				return this.openSession(request.params.sessionFile);
			case "attachSession": {
				const entry = this.sessions.get(request.params.sessionId);
				if (!entry) throw new Error("That agent is no longer running.");
				return this.opened(entry.session);
			}

			case "prompt":
				return this.prompt(request.params);

			case "openTerminal":
				return this.openTerminal(request.params);
			case "terminalInput":
				if (this.terminal?.terminalId === request.params.terminalId) this.terminal.view.input(request.params.data);
				return {};
			case "terminalResize":
				if (this.terminal?.terminalId === request.params.terminalId) this.terminal.view.resize(request.params.cols, request.params.rows);
				return {};
			case "closeTerminal":
				if (this.terminal?.terminalId === request.params.terminalId) this.terminal.view.close();
				return {};

			case "abort":
				this.declineApprovals(request.params.sessionId);
				this.dismissUi(request.params.sessionId);
				await this.get(request.params.sessionId).abort();
				return {};

			case "setPermissions":
				this.permissions = request.params;
				return {};

			case "setSpendLimits":
				this.spendLimits = request.params;
				this.updateBackgroundSpendTimer();
				return {};

			case "allowMoreSpend": {
				const { sessionId } = request.params;
				const session = this.get(sessionId);
				const step = this.spendLimits.perAgent || 0;
				if (step > 0) {
					// One more limit's worth from what it has spent now.
					const spent = billedCost(await this.costEntries(session), await this.subscriptions());
					this.extraAllowance.set(sessionId, Math.max(this.extraAllowance.get(sessionId) ?? 0, spent));
				}
				return {};
			}

			case "answerApproval": {
				const { sessionId, toolCallId, allow } = request.params;
				const key = `${sessionId}:${toolCallId}`;
				const pending = this.approvals.get(key);
				this.approvals.delete(key);
				pending?.resolve(allow);
				return {};
			}

			case "answerUi": {
				const { sessionId, requestId, value } = request.params;
				const pending = this.uiRequests.get(requestId);
				if (pending?.sessionId === sessionId) pending.resolve(value);
				return {};
			}

			case "disposeSession":
				await this.disposeSession(request.params.sessionId);
				return {};

			case "listProviders":
				return { providers: await this.listProviders() };

			case "removePiLogin":
				await (await this.runtime).logout(request.params.provider);
				return {};

			case "listPackages":
				return { packages: this.listPackages(request.params.cwd), agentDir: this.agentDir };

			case "installPackage": {
				const { source, scope, cwd } = request.params;
				await this.withPackageManager(cwd, (pm) => pm.installAndPersist(source, { local: scope === "project" }));
				return {};
			}

			case "removePackage": {
				const { source, scope, cwd } = request.params;
				const removed = await this.withPackageManager(cwd, (pm) =>
					pm.removeAndPersist(source, { local: scope === "project" }),
				);
				return { removed };
			}

			case "updatePackages":
				await this.withPackageManager(request.params.cwd, (pm) => pm.update(request.params.source));
				return {};

			case "searchPackages":
				return { results: await this.searchPackages(request.params.query, request.params.size) };

			case "startLogin":
				return { loginId: await this.startLogin(request.params.provider) };

			case "answerLogin": {
				const { loginId, promptId, value } = request.params;
				const login = this.logins.get(loginId);
				if (!login) throw new Error(`No login ${loginId}`);
				if (value === null) login.cancel();
				else login.answer(promptId, value);
				return {};
			}

			case "cancelLogin":
				this.logins.get(request.params.loginId)?.cancel();
				return {};

			case "complete":
				return this.complete(request.params);

			case "cancelComplete":
				this.completions.get(request.params.requestId)?.abort();
				return {};
		}
	}

	/**
	 * Hidden providers still show after an explicit sign-in or key (pi CLI or
	 * Hydra), but not just because the shell has a GH_TOKEN lying around.
	 */
	private isHidden(runtime: ModelRuntime, provider: string): boolean {
		if (!HIDDEN_PROVIDERS.has(provider)) return false;
		const { source } = runtime.getProviderAuthStatus(provider);
		return source !== "stored" && source !== "runtime";
	}

	/** Chat models whose provider has credentials, without hidden providers. */
	private async available(runtime: ModelRuntime): Promise<Model<any>[]> {
		return (await runtime.getAvailable()).filter((m) => !this.isHidden(runtime, m.provider));
	}

	private async listProviders(): Promise<ProviderInfo[]> {
		const runtime = await this.runtime;
		const stored = new Map((await runtime.listCredentials()).map((c) => [c.providerId, c.type]));
		const counts = new Map<string, number>();
		for (const model of runtime.getModels()) {
			if (this.isHidden(runtime, model.provider)) continue;
			counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
		}
		return [...counts].map(([provider, models]) => {
			const status = runtime.getProviderAuthStatus(provider);
			const oauth = runtime.getProvider(provider)?.auth.oauth;
			const info: ProviderInfo = { provider, name: runtime.getProvider(provider)?.name ?? provider, models, auth: "none" };
			if (oauth) info.login = oauth.name;
			switch (status.source) {
				case "runtime":
					info.auth = "hydra";
					break;
				case "stored":
					info.auth = "pi";
					info.detail = stored.get(provider) === "oauth" ? "subscription" : "api key";
					break;
				case "environment":
					info.auth = "environment";
					info.detail = status.label;
					break;
				case "fallback":
				case "models_json_key":
				case "models_json_command":
					info.auth = "config";
					info.detail = status.label;
					break;
			}
			if (provider === FAUX_PROVIDER && this.faux) {
				info.auth = "config";
				info.detail = "HYDRA_PI_FAUX";
			}
			return info;
		});
	}

	/** Runs pi's login flow for `provider`, relaying each step as a `login` event. */
	private async startLogin(provider: string): Promise<string> {
		const runtime = await this.runtime;
		if (!runtime.getProvider(provider)?.auth.oauth) {
			const known = runtime.getProviders().filter((p) => p.auth.oauth).map((p) => p.id).join(", ");
			throw new Error(`${provider} has no subscription login. Providers with one: ${known}.`);
		}
		for (const other of this.logins.values()) {
			if (other.provider === provider) other.cancel();
		}
		const loginId = randomUUID();
		const emit = (data: LoginEvent) => this.send({ event: "login", loginId, provider, data });
		const login = new Login(provider, emit);
		this.logins.set(loginId, login);
		void runtime
			.login(provider, "oauth", login.interaction)
			.then(
				() => emit({ type: "done" }),
				(err) => emit(login.cancelled ? { type: "cancelled" } : { type: "error", message: err instanceof Error ? err.message : String(err) }),
			)
			.finally(() => {
				login.cancel();
				this.logins.delete(loginId);
			});
		return loginId;
	}

	private packageManager(cwd: string | undefined) {
		const dir = cwd ?? process.cwd();
		const settingsManager = SettingsManager.create(dir, this.agentDir);
		const pm = new DefaultPackageManager({ cwd: dir, agentDir: this.agentDir, settingsManager });
		return { pm, settingsManager };
	}

	private listPackages(cwd: string | undefined): PackageInfo[] {
		const dir = cwd ?? process.cwd();
		const { pm } = this.packageManager(cwd);
		return pm.listConfiguredPackages().map((p) => ({
			// pi stores local paths relative to the settings folder but matches
			// them against the cwd on remove, so hand out absolute paths.
			source: isLocalRelative(p.source)
				? resolve(p.scope === "user" ? this.agentDir : join(dir, ".pi"), p.source)
				: p.source,
			scope: p.scope,
			installed: p.installedPath !== undefined,
			...(p.installedPath ? { installedPath: p.installedPath } : {}),
			filtered: p.filtered,
		}));
	}

	/** Runs one package-manager action, streaming its progress as `package` events. */
	private async withPackageManager<T>(cwd: string | undefined, action: (pm: DefaultPackageManager) => Promise<T>): Promise<T> {
		const { pm, settingsManager } = this.packageManager(cwd);
		pm.setProgressCallback((data) => this.send({ event: "package", data: data as PackageProgress }));
		try {
			const result = await action(pm);
			await settingsManager.flush();
			return result;
		} finally {
			pm.setProgressCallback(undefined);
		}
	}

	private async searchPackages(query: string | undefined, size = 40): Promise<PackageSearchResult[]> {
		const text = ["keywords:pi-package", query?.trim()].filter(Boolean).join(" ");
		const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(text)}&size=${size}`;
		const res = await (this.options.fetch ?? fetch)(url, { headers: { accept: "application/json" } });
		if (!res.ok) throw new Error(`npm search failed: ${res.status} ${res.statusText}`);
		const body = (await res.json()) as {
			objects?: { package?: { name?: string; version?: string; description?: string; date?: string; links?: { npm?: string; repository?: string } } }[];
		};
		return (body.objects ?? []).flatMap(({ package: p }) =>
			p?.name
				? [
						{
							name: p.name,
							version: p.version ?? "",
							description: p.description ?? "",
							date: p.date,
							url: p.links?.repository ?? p.links?.npm,
						},
					]
				: [],
		);
	}

	private async createSession(params: HostParams<"createSession">): Promise<SessionInfo> {
		const { model, notice } = await this.pickModel(params.model);
		let cwd = params.cwd;
		if (params.worktree) {
			const name = typeof params.worktree === "object" ? params.worktree.name : undefined;
			cwd = (await this.worktrees.create({ cwd, name })).cwd;
		}
		const sessionManager =
			params.persist === false ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, this.sessionDir(cwd));
		const session = await this.startSession(cwd, sessionManager, model);
		// A new agent starts with the default tools; an opened one keeps its own.
		applyExtensionDefaults(session);
		return { ...this.sessionInfo(session), ...(notice ? { notice } : {}) };
	}

	/**
	 * The model for a new or reopened agent: the one asked for, else pi's default
	 * (settings.json), else another from the same provider, else the first with
	 * credentials. A model that no longer
	 * exists (providers retire them) falls back with a notice instead of failing.
	 */
	private async pickModel(ref: ModelRef | undefined): Promise<{ model: Model<any>; notice?: string }> {
		const runtime = await this.runtime;
		const available = await this.available(runtime);
		// Compare by name: registered providers' models are copies in the available list.
		const usable = (m: Model<any> | undefined) =>
			m && (available.some((a) => a.provider === m.provider && a.id === m.id) || this.options.resolveModel?.({ provider: m.provider, id: m.id }) === m);
		const wanted = ref ? this.findModel(runtime, ref) : undefined;
		if (wanted && usable(wanted)) return { model: wanted };

		const settings = this.options.settingsManager ?? SettingsManager.create(process.cwd(), this.agentDir);
		const defaultProvider = settings.getDefaultProvider();
		const defaultId = settings.getDefaultModel();
		const piDefault = defaultProvider && defaultId ? this.findModel(runtime, { provider: defaultProvider, id: defaultId }) : undefined;
		const sameProvider = ref ? available.find((m) => m.provider === ref.provider) : undefined;
		const model = (usable(piDefault) ? piDefault : undefined) ?? sameProvider ?? available[0] ?? wanted;
		if (!model) {
			throw new Error("No provider is set up yet. Sign in with a subscription or add an API key to start an agent.");
		}
		const missing = ref ?? (defaultProvider && defaultId ? { provider: defaultProvider, id: defaultId } : undefined);
		const why = !missing ? undefined : !wanted && !(ref ? undefined : piDefault) ? "isn't available any more" : "has no credentials";
		const notice = missing && (ref || !piDefault || !usable(piDefault))
			? `${missing.provider}/${missing.id} ${why}. Using ${model.provider}/${model.id}.`
			: undefined;
		return { model, ...(notice ? { notice } : {}) };
	}

	/** Resume a saved session (the JSONL file pi wrote), or return it if it is already open. */
	private async openSession(sessionFile: string): Promise<OpenedSession> {
		const open = [...this.sessions.values()].find((e) => e.session.sessionFile === sessionFile)?.session;
		if (open) return this.opened(open);
		if (!sessionFile.endsWith(".jsonl")) throw new Error(`Not a pi session: ${sessionFile}`);
		const sessionManager = SessionManager.open(sessionFile);
		const gone = this.worktrees.find(sessionManager.getCwd(), { removed: true });
		if (gone?.removed) {
			throw new Error(`This agent worked in worktree ${gone.branch}, which was merged or removed, so it can't be continued.`);
		}
		const saved = sessionManager.buildSessionContext().model;
		const { model, notice } = await this.pickModel(saved ? { provider: saved.provider, id: saved.modelId } : undefined);
		const session = await this.startSession(sessionManager.getCwd(), sessionManager, model);
		return { ...this.sessionInfo(session), ...(notice ? { notice } : {}), history: transcriptOf(session) };
	}

	/** An open session as the workbench redraws it: transcript, whether it is working, and its unanswered questions. */
	private opened(session: AgentSession): OpenedSession {
		const sessionId = session.sessionId;
		const pending = [...this.approvals.values(), ...this.uiRequests.values()]
			.filter((p) => p.sessionId === sessionId)
			.sort((a, b) => a.seq - b.seq)
			.map((p) => p.event);
		return { ...this.sessionInfo(session), history: transcriptOf(session), busy: session.isStreaming, pending };
	}

	private async startSession(cwd: string, sessionManager: SessionManager, model: Model<any>): Promise<AgentSession> {
		// The session id is known only once pi made the session; snapshots are taken during prompts, after that.
		let sessionId = "";
		let extensionEvents: EventBus | undefined;
		const send = (data: HydraAgentEvent) => this.send({ event: "session", sessionId, data });
		const shadow = this.shadowFor(cwd);
		const extensions: InlineExtension[] = [
			{
				name: "hydra-snapshots",
				hidden: true,
				factory: (pi) =>
					snapshotEdits(pi, cwd, send, () =>
						this.permissions.mode === "readOnly"
							? "Read-only mode: the user turned file edits off. Do not try to change files, with the shell either; describe the change instead, or ask them to switch modes."
							: undefined,
					),
			},
			{
				name: "hydra-tools",
				hidden: true,
				factory: (pi) => {
					extensionEvents = pi.events;
					trackTools(pi, {
						shadow,
						send,
						approve: (toolCallId, toolName, input, signal) => this.permit(sessionId, cwd, toolCallId, toolName, input, signal),
					});
				},
			},
		];
		extensions.push({ name: "hydra-ask-user", hidden: true, factory: (pi) => registerAskUser(pi) });
		extensions.push({
			name: "hydra-worktrees",
			hidden: true,
			factory: (pi) => registerWorktreeTools(pi, this.worktrees, { sessionId: () => sessionId, inUse: (path) => this.agentsIn(path).length > 0 }),
		});
		extensions.push({
			name: "hydra-inspector",
			hidden: true,
			factory: (pi) =>
				recordRequests(pi, (payload, model) => {
					this.lastRequests.set(sessionId, { payload, model, at: new Date() });
					send({ type: "providerRequest" });
				}),
		});
		if (this.faux) extensions.push({ name: "hydra-faux-tools", hidden: true, factory: (pi) => registerFauxTools(pi, cwd) });
		const settingsManager = this.options.settingsManager;
		let resourceLoader = await this.options.resourceLoader?.(cwd, extensions);
		if (!resourceLoader) {
			resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir: this.agentDir,
				settingsManager: settingsManager ?? SettingsManager.create(cwd, this.agentDir),
				extensionFactories: extensions,
			});
			await resourceLoader.reload();
		}
		const options: CreateAgentSessionOptions = {
			cwd,
			agentDir: this.agentDir,
			modelRuntime: await this.runtime,
			sessionManager,
			model,
			resourceLoader,
			...(settingsManager ? { settingsManager } : {}),
			...(this.options.tools ? { tools: this.options.tools } : {}),
		};
		const { session } = await createAgentSession(options);

		sessionId = session.sessionId;
		const unsubscribe = session.subscribe((event) => {
			// pi retries any 429, but some are account limits a retry can't fix.
			if (event.type === "auto_retry_start" && NOT_TRANSIENT.test(event.errorMessage)) {
				// The retry's abort controller is made after this event; cancel it once it exists.
				queueMicrotask(() => session.abortRetry());
				return;
			}
			if (event.type === "message_start" && event.message.role === "user") this.echoUserMessage(sessionId, event.message);
			const data = translate(event);
			if (data) this.send({ event: "session", sessionId, data });
			// After each model reply (before its tool calls run), and after each turn for subagents' results.
			if ((event.type === "message_end" && event.message.role === "assistant") || event.type === "turn_end") {
				void this.enforceSpend(session).catch(() => undefined);
			}
			if (event.type === "agent_end") this.spendStopped.delete(session.sessionId);
		});
		const entry: OpenAgent = {
			session,
			unsubscribe,
			stopSubagent: async (run) => extensionEvents ? requestSubagentStop(extensionEvents, run) : false,
		};
		this.sessions.set(sessionId, entry);
		this.send({ event: "agents" });
		// Before extensions bind: a package could start a subagent from session_start.
		try {
			entry.gate = await this.childGate.register(sessionId);
			if (!entry.gate) send({ type: "uiNotify", level: "warning", message: "This pi-subagents version is not supported: subagents' tool calls skip Idra's permissions." });
		} catch (err) {
			send({ type: "uiNotify", level: "warning", message: `Subagents' tool calls skip Idra's permissions: ${(err as Error).message}` });
		}
		// Gives packages a UI (their questions become cards in the agent view) and runs their session_start handlers.
		const agentViewUi = createUIContext(session.extensionRunner.getUIContext(), {
			send: send,
			ask: (question, signal) => this.askUi(sessionId, question, signal),
		});
		this.agentViewUis.set(sessionId, agentViewUi);
		await session.bindExtensions({
			mode: "rpc",
			uiContext: agentViewUi,
			onError: (err) => send({ type: "uiNotify", level: "error", message: `${basename(err.extensionPath)}: ${err.error}` }),
		});
		this.updateBackgroundSpendTimer();
		return session;
	}

	/**
	 * Whether a shell command or package tool call may run: right away in
	 * `full` mode or when it is on the allow-list; in `auto` mode when the
	 * reviewer model says it is safe; otherwise when the user says so.
	 * `input` is the command, or the tool's input as JSON.
	 */
	private async permit(
		sessionId: string,
		cwd: string,
		toolCallId: string,
		toolName: string,
		input: string,
		signal: AbortSignal | undefined,
		subagent = false,
		onReview?: (review: ToolReview) => void,
	): Promise<boolean> {
		const decided = (allow: boolean, by: NonNullable<ToolReview["by"]>, reason?: string) => {
			onReview?.({ state: allow ? "allowed" : "skipped", by, ...(reason ? { reason } : {}) });
			return allow;
		};
		const { mode, allowed = [] } = this.permissions;
		if (mode === "full") return decided(true, "full");
		if (SHELL_TOOLS.has(toolName) ? isAllowedCommand(input, allowed) : isAllowedTool(toolName, allowed)) return decided(true, "list");
		let reason: string | undefined;
		if (mode === "auto") {
			onReview?.({ state: "reviewing", by: "reviewer" });
			this.send({ event: "session", sessionId, data: { type: "commandReview", toolCallId, state: "reviewing" } });
			const review = await this.review(sessionId, cwd, toolName, input, signal);
			if (signal?.aborted) return decided(false, "reviewer", review.reason);
			if (review.allow) {
				this.send({ event: "session", sessionId, data: { type: "commandReview", toolCallId, state: "allowed", reason: review.reason } });
				return decided(true, "reviewer", review.reason);
			}
			reason = review.reason;
		}
		onReview?.({ state: "waiting", by: "user", ...(reason ? { reason } : {}) });
		return decided(await this.askApproval(sessionId, toolCallId, toolName, input, signal, reason, subagent), "user", reason);
	}

	/**
	 * A subagent's tool call, sent by its gate: the parent session's rules
	 * apply (read-only blocks edits; gated tools go through `permit`), and
	 * changes in the parent's workspace are recorded for review like the
	 * parent's own.
	 */
	private async childCall(request: ChildCallRequest, signal: AbortSignal): Promise<ChildCallReply> {
		const entry = this.sessions.get(request.sessionId);
		if (!entry) return { block: "The Idra agent that started this subagent is closed, so nothing can approve its tool calls. Stop here." };
		const { sessionId, toolName } = request;
		const cwd = entry.session.sessionManager.getCwd();
		const send = (data: HydraAgentEvent) => this.send({ event: "session", sessionId, data });
		// Prefixed, so a child's call ids can't clash with the parent's.
		const toolCallId = `subagent:${request.toolCallId}`;
		if (EDIT_TOOLS.has(toolName)) {
			if (this.permissions.mode === "readOnly") {
				return { block: "Read-only mode: the user turned file edits off, for subagents too. Do not try to change files; report the change instead." };
			}
			const raw = (request.input as { path?: unknown } | undefined)?.path;
			if (typeof raw === "string" && raw) {
				const path = resolve(request.cwd, raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
				if (this.tracksPath(sessionId, cwd, path)) {
					send({ type: "fileSnapshot", toolCallId, ...readSnapshot(path) });
					this.childCalls.set(toolCallId, { sessionId });
				}
			}
			return {};
		}
		if (!isGatedTool(toolName, request.info)) return {};
		const input = describeToolCall(toolName, request.input);
		const record = (review: ToolReview) => this.recordChildReview(sessionId, request.toolCallId, review);
		if (!(await this.permit(sessionId, cwd, toolCallId, toolName, input, signal, true, record))) {
			const what = SHELL_TOOLS.has(toolName) ? "command" : `${toolName} call`;
			return { block: `The user skipped this ${what}. Do not run it again; carry on without it or report what you need.` };
		}
		// A subagent working here, or in a worktree this session made for it.
		const shadow =
			request.cwd === cwd ? this.shadows.get(cwd)
			: this.worktrees.madeBy(sessionId).some((w) => w.path === request.cwd || isInside(w.path, request.cwd)) ? this.shadowFor(request.cwd)
			: undefined;
		if (shadow) {
			const before = shadow.snapshot();
			this.childCalls.set(toolCallId, { sessionId, before, shadow });
			await before;
		}
		return {};
	}

	/** Keeps how a subagent's call was decided, for its transcript; the oldest go past a few thousand. */
	private recordChildReview(sessionId: string, toolCallId: string, review: ToolReview): void {
		let reviews = this.childReviews.get(sessionId);
		if (!reviews) this.childReviews.set(sessionId, (reviews = new Map()));
		reviews.delete(toolCallId);
		reviews.set(toolCallId, review);
		if (reviews.size > 5000) reviews.delete(reviews.keys().next().value!);
	}

	/** A subagent's call finished: send what it changed, then tell the workbench to look again. */
	private async childResult(notice: ChildResultNotice): Promise<void> {
		const toolCallId = `subagent:${notice.toolCallId}`;
		const call = this.childCalls.get(toolCallId);
		if (!call || call.sessionId !== notice.sessionId) return;
		this.childCalls.delete(toolCallId);
		const send = (data: HydraAgentEvent) => this.send({ event: "session", sessionId: call.sessionId, data });
		if (call.before && call.shadow) {
			try {
				const from = await call.before;
				const to = await call.shadow.snapshot();
				if (from && to) for (const change of await call.shadow.changes(from, to)) send({ type: "fileSnapshot", toolCallId, ...change });
			} catch {
				// Untracked: the changes stay, only the review misses them.
			}
		}
		send({ type: "subagentToolEnd", toolCallId });
	}

	/** The reviewer model's verdict on a tool call; a failed review asks the user. */
	private async review(sessionId: string, cwd: string, toolName: string, input: string, signal: AbortSignal | undefined): Promise<{ allow: boolean; reason: string }> {
		const session = this.sessions.get(sessionId)?.session;
		const abort = new AbortController();
		const onAbort = () => abort.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => abort.abort(), 30_000);
		try {
			const runtime = await this.runtime;
			const ref = this.permissions.reviewModel;
			const model = ref ? this.findModel(runtime, ref) : session?.model;
			if (!model) return { allow: false, reason: ref ? `The reviewer model ${ref.provider}/${ref.id} is not available.` : "No reviewer model." };
			const request = session ? lastUserText(session.messages) : undefined;
			const text = await this.streamText(
				runtime,
				model,
				{ system: REVIEW_SYSTEM, prompt: reviewPrompt(toolName, input, cwd, request), maxTokens: 200, temperature: 0 },
				abort,
			);
			return parseReview(text);
		} catch (err) {
			return { allow: false, reason: `The reviewer model failed: ${abort.signal.aborted && !signal?.aborted ? "timed out" : (err as Error).message}` };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/** Asks the workbench whether a tool call may run. */
	private askApproval(
		sessionId: string,
		toolCallId: string,
		toolName: string,
		command: string,
		signal: AbortSignal | undefined,
		reason?: string,
		subagent = false,
	): Promise<boolean> {
		if (signal?.aborted) return Promise.resolve(false);
		return new Promise((resolve) => {
			const key = `${sessionId}:${toolCallId}`;
			const inTerminal = new AbortController();
			const done = (allow: boolean) => {
				signal?.removeEventListener("abort", onAbort);
				inTerminal.abort();
				this.approvals.delete(key);
				resolve(allow);
			};
			const onAbort = () => {
				if (!this.approvals.has(key)) return;
				done(false);
				this.send({ event: "session", sessionId, data: { type: "approvalDismiss", toolCallId } });
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const event: HydraAgentEvent = { type: "approvalRequest", toolCallId, toolName, command, ...(reason ? { reason } : {}), ...(subagent ? { subagent } : {}) };
			this.approvals.set(key, { sessionId, resolve: done, event, seq: ++this.questionSeq });
			this.send({ event: "session", sessionId, data: event });
			// Ask in the terminal view too; whichever view answers first decides.
			const terminal = this.terminal?.sessionId === sessionId ? this.terminal.view : undefined;
			void terminal?.askApproval(toolName, command, reason, inTerminal.signal).then((allow) => {
				if (allow === undefined || !this.approvals.has(key)) return;
				done(allow);
				this.send({ event: "session", sessionId, data: { type: "approvalDismiss", toolCallId } });
			});
		});
	}

	/**
	 * Shows a user message in the agent view when the agent view didn't send
	 * it: a prompt typed in the terminal view. The agent view draws its own
	 * prompts when it sends them.
	 */
	private echoUserMessage(sessionId: string, message: unknown): void {
		const m = message as { content?: unknown };
		const text = stripContext(typeof m.content === "string" ? m.content : textOf(message));
		const sent = this.sentPrompts.get(sessionId);
		const i = sent?.indexOf(text) ?? -1;
		if (sent && i >= 0) {
			sent.splice(i, 1);
			return;
		}
		if (text) this.send({ event: "session", sessionId, data: { type: "userMessage", text } });
	}

	/**
	 * Opens pi's TUI on a running session, drawing into a workbench terminal.
	 * A second view closes the first: pi's TUI keeps its keybindings and theme
	 * in module globals, so two in one process would fight over them.
	 */
	private async openTerminal(params: HostParams<"openTerminal">): Promise<HostResults["openTerminal"]> {
		const session = this.get(params.sessionId);
		const agentViewUi = this.agentViewUis.get(params.sessionId);
		if (!agentViewUi) throw new Error("That agent is still starting.");
		this.terminal?.view.close();
		const terminalId = randomUUID();
		const emit = (data: { type: "output"; data: string } | { type: "exit" }) => this.send({ event: "terminal", terminalId, data });
		const view = new TerminalView({
			session,
			cols: params.cols,
			rows: params.rows,
			agentViewUi,
			agentDir: this.agentDir,
			beforePrompt: async () => {
				const hit = await this.spendLimitHit(session);
				if (!hit) return undefined;
				this.send({ event: "session", sessionId: params.sessionId, data: { type: "spendLimit", ...hit, stopped: false } });
				return "This agent reached its spend limit. Raise the limit in Idra to keep going.";
			},
			output: (data) => emit({ type: "output", data }),
			onExit: () => {
				if (this.terminal?.terminalId === terminalId) this.terminal = undefined;
				emit({ type: "exit" });
			},
		});
		this.terminal = { terminalId, sessionId: params.sessionId, view };
		// Not awaited: init() waits on the terminal's color reply, which needs the workbench to be drawing already.
		view.start().catch((err) => {
			emit({ type: "output", data: `\r\n${err instanceof Error ? err.message : String(err)}\r\n` });
			view.close();
		});
		return { terminalId };
	}

	/** Asks the workbench a package's question; resolves with undefined when it is cancelled or dismissed. */
	private askUi(sessionId: string, question: UiQuestion, signal: AbortSignal | undefined): Promise<unknown> {
		if (signal?.aborted) return Promise.resolve(undefined);
		const requestId = randomUUID();
		return new Promise((resolve) => {
			const done = (value: unknown) => {
				signal?.removeEventListener("abort", onAbort);
				if (!this.uiRequests.delete(requestId)) return;
				if (value === undefined) this.send({ event: "session", sessionId, data: { type: "uiDismiss", requestId } });
				resolve(value);
			};
			const onAbort = () => done(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });
			const event: HydraAgentEvent = { type: "uiRequest", requestId, ...question };
			this.uiRequests.set(requestId, { sessionId, resolve: done, event, seq: ++this.questionSeq });
			this.send({ event: "session", sessionId, data: event });
		});
	}

	private dismissUi(sessionId: string): void {
		for (const pending of [...this.uiRequests.values()]) {
			if (pending.sessionId === sessionId) pending.resolve(undefined);
		}
	}

	private declineApprovals(sessionId: string): void {
		for (const pending of [...this.approvals.values()]) {
			if (pending.sessionId === sessionId) pending.resolve(false);
		}
	}

	/** Where pi keeps a project's sessions: the same folder the pi CLI uses, under our agent dir. */
	private sessionDir(cwd: string): string {
		const dir = join(this.agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	private sessionInfo(session: AgentSession): SessionInfo {
		const cwd = session.sessionManager.getCwd();
		const worktree = this.worktrees.infoOf(cwd);
		return {
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			cwd,
			model: session.model ? { provider: session.model.provider, id: session.model.id } : undefined,
			...(worktree ? { worktree } : {}),
		};
	}

	/** Whether a subagent's edit of `path` shows in the session's review: it is in the session's folder or a worktree the session made. */
	private tracksPath(sessionId: string, cwd: string, path: string): boolean {
		return isInside(cwd, path) || this.worktrees.madeBy(sessionId).some((w) => isInside(w.path, path));
	}

	/** One snapshot repo per folder an agent works in (a project or a worktree). */
	private shadowFor(cwd: string): ShadowRepo {
		let shadow = this.shadows.get(cwd);
		if (!shadow) {
			shadow = new ShadowRepo(cwd, join(this.agentDir, "hydra", "snapshots"), { exclude: [this.agentDir] });
			this.shadows.set(cwd, shadow);
			void shadow.snapshot(); // hash the workspace now, so the first command does not wait for it
		}
		return shadow;
	}

	/** Open sessions that work in `path` or below it. */
	private agentsIn(path: string): AgentSession[] {
		return [...this.sessions.values()].map((e) => e.session).filter((s) => isInside(path, s.sessionManager.getCwd()));
	}

	private async gitInfo(cwd: string): Promise<HostResults["gitInfo"]> {
		const checkout = await this.worktrees.checkoutOf(cwd);
		if (!checkout) return { repo: false };
		try {
			await git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		} catch {
			return { repo: false };
		}
		const branch = (await git(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
		return { repo: true, ...(branch ? { branch } : {}) };
	}

	private async finishWorktree(params: HostParams<"finishWorktree">): Promise<HostResults["finishWorktree"]> {
		const open = this.agentsIn(params.path);
		if (open.length > 0) {
			if (!params.closeAgents) throw new Error(`${open.length === 1 ? "An agent is" : `${open.length} agents are`} still open in this worktree.`);
			for (const session of open) await this.disposeSession(session.sessionId);
		}
		const result = await this.worktrees.finish(params.path, params.action, params.message);
		this.send({ event: "agents" });
		return result;
	}

	private async setModel(params: { sessionId: string; model: ModelRef }): Promise<SessionInfo> {
		const session = this.get(params.sessionId);
		const model = this.findModel(await this.runtime, params.model);
		if (!model) throw new Error(`Unknown model ${params.model.provider}/${params.model.id}`);
		await session.setModel(model);
		return this.sessionInfo(session);
	}

	/** What `session` has cost so far and how full its context is. */
	private async usage(session: AgentSession): Promise<SessionUsage> {
		const stats = session.getSessionStats();
		const provider = session.model?.provider;
		const runtime = await this.runtime;
		const subscription = provider !== undefined && (await runtime.listCredentials()).some((c) => c.providerId === provider && c.type === "oauth");
		const context = stats.contextUsage;
		const limits = await this.spendAgainstLimits(session);
		return {
			cost: stats.cost,
			tokens: { ...stats.tokens },
			subscription,
			autoCompaction: session.autoCompactionEnabled,
			subagentCost: subagentCost(await this.costEntries(session), new Set()),
			...(context ? { context: { tokens: context.tokens, window: context.contextWindow, percent: context.percent } } : {}),
			...(limits.agent || limits.day ? { limits } : {}),
		};
	}

	/** Providers the user is logged in to with a subscription: their use is not billed per token. */
	private async subscriptions(): Promise<Set<string>> {
		const runtime = await this.runtime;
		return new Set((await runtime.listCredentials()).filter((c) => c.type === "oauth").map((c) => c.providerId));
	}

	/** Spend against each limit that is set. The daily total is only read when there is a daily limit. */
	private async spendAgainstLimits(session: AgentSession): Promise<NonNullable<SessionUsage["limits"]>> {
		const { perAgent, perDay } = this.spendLimits;
		if (!(perAgent && perAgent > 0) && !(perDay && perDay > 0)) return {};
		const subs = await this.subscriptions();
		const limits: NonNullable<SessionUsage["limits"]> = {};
		const background = perDay && perDay > 0 ? await this.backgroundCharges() : undefined;
		if (perAgent && perAgent > 0) {
			const spent = billedCost(await this.costEntries(session, background), subs);
			limits.agent = { spent, limit: perAgent + (this.extraAllowance.get(session.sessionId) ?? 0) };
		}
		if (background && perDay && perDay > 0) {
			limits.day = { spent: await this.savedSpend.today(this.openSpend(background), subs, background), limit: perDay };
		}
		return limits;
	}

	/** A session's entries with what its background subagents cost, waited for or not. */
	private async costEntries(session: AgentSession, background?: ReadonlyMap<string, readonly ChildCharge[]>): Promise<unknown[]> {
		const entries = session.sessionManager.getEntries();
		const file = session.sessionFile;
		return withBackground(entries, file ? (background ? background.get(file) ?? [] : await this.subagentRuns.charges(file)) : []);
	}

	/** One snapshot for both open and closed parents; don't read children of other hosts' unsaved sessions. */
	private backgroundCharges(): Promise<Map<string, ChildCharge[]>> {
		const sessionRoot = join(this.agentDir, "sessions");
		const open = new Set([...this.sessions.values()].map(({ session }) => session.sessionFile));
		return this.subagentRuns.chargesBySession((file) => open.has(file) || (file.endsWith(".jsonl") && isInside(sessionRoot, file)));
	}

	private openSpend(background: ReadonlyMap<string, readonly ChildCharge[]>): OpenSpend[] {
		return [...this.sessions.values()].map(({ session }) => {
			const file = session.sessionFile;
			return {
				file,
				cwd: session.sessionManager.getCwd(),
				entries: withBackground(session.sessionManager.getEntries(), file ? background.get(file) ?? [] : []),
			};
		});
	}

	/** What agents spent per project, worktrees included, from every saved session and closed sessions' unawaited background runs. */
	private async projectSpend(): Promise<HostResults["projectSpend"]> {
		const background = await this.backgroundCharges();
		const spend = await this.savedSpend.byFolder(this.openSpend(background), await this.subscriptions(), (cwd) => this.worktrees.projectOf(cwd), background);
		return { projects: [...spend].map(([cwd, s]) => ({ cwd, ...s })).filter((p) => p.listTotal > 0) };
	}

	/** The first limit `session` has reached, if any. */
	private async spendLimitHit(session: AgentSession): Promise<{ scope: "agent" | "day"; spent: number; limit: number } | undefined> {
		const limits = await this.spendAgainstLimits(session);
		if (limits.agent && limits.agent.spent >= limits.agent.limit) return { scope: "agent", ...limits.agent };
		if (limits.day && limits.day.spent >= limits.day.limit) return { scope: "day", ...limits.day };
		return undefined;
	}

	/** After each model reply and turn: stops a working agent that went over a limit. */
	private async enforceSpend(session: AgentSession): Promise<void> {
		const sessionId = session.sessionId;
		if (this.spendStopped.has(sessionId) || !this.sessions.has(sessionId)) return;
		const hit = await this.spendLimitHit(session);
		if (!hit || !session.isStreaming || this.spendStopped.has(sessionId)) return;
		this.spendStopped.add(sessionId);
		this.send({ event: "session", sessionId, data: { type: "spendLimit", ...hit, stopped: true } });
		this.declineApprovals(sessionId);
		this.dismissUi(sessionId);
		await session.abort();
	}

	private updateBackgroundSpendTimer(): void {
		const { perAgent = 0, perDay = 0 } = this.spendLimits;
		if (this.disposing || !(perAgent > 0 || perDay > 0) || ![...this.sessions.values()].some(({ session }) => session.sessionFile)) {
			clearInterval(this.backgroundSpendTimer);
			this.backgroundSpendTimer = undefined;
			return;
		}
		this.backgroundSpendTimer ??= setInterval(() => {
			if (this.checkingBackgroundSpend) return;
			this.checkingBackgroundSpend = true;
			void this.enforceBackgroundSpend().catch(() => undefined).finally(() => { this.checkingBackgroundSpend = false; });
		}, BACKGROUND_SPEND_POLL_MS).unref();
	}

	private async enforceBackgroundSpend(): Promise<void> {
		const limits = this.spendLimits;
		const { perAgent = 0, perDay = 0 } = limits;
		const owners = new Map<string, OpenAgent>();
		for (const entry of this.sessions.values()) {
			if (entry.session.sessionFile) owners.set(entry.session.sessionFile, entry);
		}
		const active = await this.subagentRuns.activeRuns(new Set(owners.keys()));
		const dirs = new Set(active.map((run) => run.dir));
		for (const dir of this.backgroundStopStatus.keys()) if (!dirs.has(dir)) this.backgroundStopStatus.delete(dir);
		const pending = new Map<string, ActiveSubagentRun[]>();
		for (const run of active) {
			if (this.backgroundStopStatus.get(run.dir) === "accepted") continue;
			const runs = pending.get(run.sessionFile) ?? [];
			runs.push(run);
			pending.set(run.sessionFile, runs);
		}
		if (pending.size === 0) return;

		const subs = await this.subscriptions();
		const background = perDay > 0 ? await this.backgroundCharges() : undefined;
		const open = background ? this.openSpend(background) : [];
		const daySpent = background ? await this.savedSpend.today(open, subs, background) : 0;
		const entriesByFile = new Map(open.map((s) => [s.file, s.entries]));
		await Promise.all([...pending].map(async ([file, runs]) => {
			const owner = owners.get(file)!;
			const { session } = owner;
			const sessionId = session.sessionId;
			const spent = perAgent > 0 ? billedCost(entriesByFile.get(file) ?? await this.costEntries(session), subs) : 0;
			const limit = perAgent + (this.extraAllowance.get(sessionId) ?? 0);
			const hit = perAgent > 0 && spent >= limit ? { scope: "agent" as const, spent, limit }
				: perDay > 0 && daySpent >= perDay ? { scope: "day" as const, spent: daySpent, limit: perDay }
				: undefined;
			const stillOpen = () => !this.disposing && this.sessions.get(sessionId) === owner;
			if (!hit || !stillOpen() || this.spendLimits !== limits) return;
			const stops = await Promise.all(runs.map(async (run) => {
				const accepted = await owner.stopSubagent(run).catch(() => false);
				if (!stillOpen()) return false;
				if (!accepted && !this.backgroundStopStatus.has(run.dir)) {
					this.send({ event: "session", sessionId, data: { type: "uiNotify", level: "warning", message: `Spending limit reached, but pi-subagents did not confirm the stop request for ${run.id}. Idra will retry.` } });
				}
				this.backgroundStopStatus.set(run.dir, accepted ? "accepted" : "failed");
				return accepted;
			}));
			if (stillOpen() && stops.some(Boolean)) {
				this.send({ event: "session", sessionId, data: { type: "spendLimit", ...hit, stopped: true, background: true } });
			}
		}));
	}

	/** One of the open agents, with the state shown in the workbench. */
	private liveSession(session: AgentSession): LiveSession {
		const sessionId = session.sessionId;
		const waiting = [...this.approvals.values(), ...this.uiRequests.values()].filter((p) => p.sessionId === sessionId).length;
		const first = transcriptOf(session).find((h) => h.kind === "user");
		const title = session.sessionManager.getSessionName() || (first?.kind === "user" ? first.text : "");
		return { ...this.sessionInfo(session), title, busy: session.isStreaming, waiting };
	}

	/** Reads only each session file's header line (its cwd) and its date, so it stays quick with many sessions. */
	private async listProjects(): Promise<SavedProject[]> {
		const root = join(this.agentDir, "sessions");
		const projects = new Map<string, SavedProject>();
		const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			dirs
				.filter((d) => d.isDirectory())
				.map(async (d) => {
					const dir = join(root, d.name);
					const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl"));
					for (const file of files) {
						const path = join(dir, file);
						const [folder, info] = await Promise.all([sessionCwd(path), stat(path).catch(() => undefined)]);
						if (!folder || !info || info.size === 0) continue;
						const cwd = this.worktrees.projectOf(folder);
						const modified = info.mtime.toISOString();
						const known = projects.get(cwd);
						if (!known) projects.set(cwd, { cwd, modified, sessions: 1 });
						else {
							known.sessions++;
							if (modified > known.modified) known.modified = modified;
						}
					}
				}),
		);
		return [...projects.values()].sort((a, b) => b.modified.localeCompare(a.modified));
	}

	private async listSessions(cwd: string): Promise<SavedSession[]> {
		const folders: { cwd: string; worktree?: WorktreeInfo }[] = [{ cwd }, ...this.worktrees.folders(cwd)];
		const lists = await Promise.all(
			folders.map(async (f) => (await SessionManager.list(f.cwd, this.sessionDir(f.cwd))).map((s) => ({ ...s, worktree: f.worktree }))),
		);
		return lists
			.flat()
			.filter((s) => s.messageCount > 0)
			.sort((a, b) => b.modified.getTime() - a.modified.getTime())
			.map((s) => ({
				sessionFile: s.path,
				id: s.id,
				name: s.name,
				firstMessage: stripContext(s.firstMessage),
				modified: s.modified.toISOString(),
				messageCount: s.messageCount,
				open: [...this.sessions.values()].some((e) => e.session.sessionFile === s.path),
				...(s.worktree ? { worktree: s.worktree } : {}),
			}));
	}

	private async prompt(params: { sessionId: string; text: string; whileBusy?: "steer" | "followUp"; context?: PromptContext }): Promise<HostResults["prompt"]> {
		const session = this.get(params.sessionId);
		const hit = await this.spendLimitHit(session);
		if (hit) {
			this.send({ event: "session", sessionId: params.sessionId, data: { type: "spendLimit", ...hit, stopped: false } });
			return { accepted: false, blocked: "spendLimit" };
		}
		const text = withContext(params.text, params.context);
		const sent = this.sentPrompts.get(params.sessionId) ?? [];
		this.sentPrompts.set(params.sessionId, [...sent, stripContext(text)]);
		const forget = () => {
			const list = this.sentPrompts.get(params.sessionId);
			const i = list?.indexOf(stripContext(text)) ?? -1;
			if (list && i >= 0) list.splice(i, 1);
		};
		return new Promise<{ accepted: boolean }>((resolve, reject) => {
			let settled = false;
			const run = session.prompt(text, {
				streamingBehavior: params.whileBusy ?? "followUp",
				// Called once pi has started, steered or queued the prompt. A rejected
				// prompt comes with an error from run below, which says why.
				preflightResult: () => {
					settled = true;
					resolve({ accepted: true });
				},
			});
			// prompt() resolves when the whole run ends. Errors after acceptance
			// arrive as events; errors before it reject the request.
			run.then(
				() => {
					if (!settled) {
						forget();
						resolve({ accepted: false });
					}
				},
				(err) => {
					if (!settled) {
						forget();
						reject(err);
					}
				},
			);
		});
	}

	/**
	 * One completion with no session, tools or history: Cmd+K edits and
	 * autocomplete. Only the text parts of the answer are returned. The answer
	 * streams in, so reading can stop early: after `stopAfter` appears, or after
	 * `maxLines` lines. With `fim`, models that have a fill-in-the-middle
	 * endpoint use it instead of chat (the result says which one answered).
	 */
	private async complete(params: HostParams<"complete">): Promise<HostResults["complete"]> {
		const runtime = await this.runtime;
		const model = params.model ? this.findModel(runtime, params.model) : (await this.pickModel(undefined)).model;
		if (!model) throw new Error(`Unknown model ${params.model!.provider}/${params.model!.id}. Pick another one in settings.`);
		const ref = { provider: model.provider, id: model.id };
		const abort = new AbortController();
		if (params.requestId) {
			this.completions.get(params.requestId)?.abort();
			this.completions.set(params.requestId, abort);
		}
		try {
			if (params.fim && supportsFim(model)) {
				const text = await completeFim(runtime, model, {
					prefix: params.fim.prefix,
					suffix: params.fim.suffix,
					maxTokens: params.maxTokens ?? 256,
					maxLines: params.fim.maxLines ?? params.maxLines,
					signal: abort.signal,
				}).catch((err) => {
					if (abort.signal.aborted) throw new Error("Cancelled");
					throw err;
				});
				if (text !== undefined) return { text, model: ref, fim: true };
			}
			const text = await this.streamText(runtime, model, params, abort).catch(async (err: Error) => {
				// Some APIs (OpenAI reasoning models, Codex) refuse sampling settings.
				if (params.temperature !== undefined && /temperature/i.test(err.message) && !abort.signal.aborted) {
					return this.streamText(runtime, model, { ...params, temperature: undefined }, abort);
				}
				throw err;
			});
			return { text, model: ref };
		} finally {
			if (params.requestId && this.completions.get(params.requestId) === abort) this.completions.delete(params.requestId);
		}
	}

	private async streamText(runtime: ModelRuntime, model: Model<any>, params: HostParams<"complete">, abort: AbortController): Promise<string> {
		const reasoning = Boolean(model.reasoning);
		const options: Record<string, unknown> = { signal: abort.signal, sessionId: this.completionSessionId };
		if (reasoning) {
			// Think as little as the model allows: these answers are short and wanted now.
			options.reasoning = model.thinkingLevelMap?.minimal === null ? "low" : "minimal";
			// Thinking counts against the budget too.
			if (params.maxTokens) options.maxTokens = params.maxTokens + 4096;
		} else {
			if (params.maxTokens) options.maxTokens = params.maxTokens;
			if (params.temperature !== undefined) options.temperature = params.temperature;
		}
		const stream = runtime.streamSimple(
			model,
			{ systemPrompt: params.system, messages: [{ role: "user", content: params.prompt, timestamp: Date.now() }] },
			options,
		);
		let text = "";
		for await (const event of stream) {
			if (event.type === "text_delta") {
				text += event.delta;
				const stop = params.stopAfter ? text.indexOf(params.stopAfter) : -1;
				if (stop >= 0) {
					abort.abort();
					return text.slice(0, stop + params.stopAfter!.length);
				}
				if (params.maxLines && text.split("\n").length > params.maxLines) {
					abort.abort();
					return text.split("\n").slice(0, params.maxLines).join("\n");
				}
			} else if (event.type === "done") {
				return event.message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			} else if (event.type === "error") {
				if (event.reason === "aborted" || abort.signal.aborted) throw new Error("Cancelled");
				throw new Error(event.error.errorMessage ? readableError(event.error.errorMessage) : "The model returned an error.");
			}
		}
		if (abort.signal.aborted) throw new Error("Cancelled");
		return text;
	}

	private async disposeSession(sessionId: string) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		if (this.terminal?.sessionId === sessionId) this.terminal.view.close();
		this.declineApprovals(sessionId);
		this.dismissUi(sessionId);
		this.sessions.delete(sessionId);
		this.updateBackgroundSpendTimer();
		this.agentViewUis.delete(sessionId);
		this.sentPrompts.delete(sessionId);
		this.lastRequests.delete(sessionId);
		this.disabledTools.delete(sessionId);
		this.extraAllowance.delete(sessionId);
		this.spendStopped.delete(sessionId);
		this.send({ event: "agents" });
		entry.gate?.dispose();
		for (const [id, call] of this.childCalls) if (call.sessionId === sessionId) this.childCalls.delete(id);
		this.childReviews.delete(sessionId);
		entry.unsubscribe();
		if (entry.session.isStreaming) await entry.session.abort();
		entry.session.dispose();
	}

	private get(sessionId: string): AgentSession {
		const entry = this.sessions.get(sessionId);
		if (!entry) throw new Error(`No session ${sessionId}`);
		return entry.session;
	}

	private findModel(runtime: ModelRuntime, ref: ModelRef): Model<any> | undefined {
		return runtime.getModel(ref.provider, ref.id) ?? this.options.resolveModel?.(ref);
	}
}

/** 429s about the account, not the load: buying credits or a plan, not waiting, fixes them. */
const NOT_TRANSIENT = /credits_required|usage credits are required|billing_hard_limit|insufficient_balance|payment.?required/i;

function isLocalRelative(source: string): boolean {
	return !/^(npm:|git:|git@|https?:|ssh:|~)/.test(source) && !isAbsolute(source);
}

function toModelInfo(model: Model<any>): ModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		reasoning: Boolean(model.reasoning),
		contextWindow: model.contextWindow,
	};
}

/** The user's latest message, without the editor context Hydra appended to it. */
function lastUserText(messages: readonly unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as { role?: string; content?: unknown };
		if (message.role === "user") return stripContext(typeof message.content === "string" ? message.content : textOf(message));
	}
	return undefined;
}

/** A transcript the workbench can redraw: user and assistant text, and each tool call with how it ended. */
/** The cwd in a pi session file's first line (its header). */
async function sessionCwd(path: string): Promise<string | undefined> {
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return undefined;
	try {
		const buffer = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const line = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0];
		const header = JSON.parse(line) as { type?: string; cwd?: unknown };
		return header.type === "session" && typeof header.cwd === "string" && header.cwd ? header.cwd : undefined;
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * The whole conversation as the user saw it, from the session's branch rather
 * than the model's context: messages a compaction summarized stay visible,
 * with a marker where it happened.
 */
function transcriptOf(session: AgentSession): HistoryItem[] {
	const messages: unknown[] = [];
	for (const entry of session.sessionManager.getBranch()) {
		if (entry.type === "message") messages.push(entry.message);
		else if (entry.type === "compaction") messages.push({ role: "compactionSummary", tokensBefore: entry.tokensBefore });
	}
	return toHistory(messages);
}

export function toHistory(messages: readonly unknown[]): HistoryItem[] {
	const items: HistoryItem[] = [];
	const tools = new Map<string, Extract<HistoryItem, { kind: "tool" }>>();
	for (const message of messages as { role?: string; content?: unknown; toolCallId?: string; isError?: boolean; tokensBefore?: number }[]) {
		if (message.role === "compactionSummary") {
			items.push({ kind: "compaction", tokensBefore: message.tokensBefore ?? 0 });
		} else if (message.role === "user") {
			const text = stripContext(typeof message.content === "string" ? message.content : textOf(message));
			if (text) items.push({ kind: "user", text });
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content as { type: string; text?: string; id?: string; name?: string; arguments?: unknown }[]) {
				if (part.type === "text" && part.text) {
					const last = items[items.length - 1];
					if (last?.kind === "assistant") last.text += part.text;
					else items.push({ kind: "assistant", text: part.text });
				} else if (part.type === "toolCall" && part.id && part.name) {
					const tool = { kind: "tool" as const, toolCallId: part.id, toolName: part.name, args: part.arguments, isError: false };
					tools.set(part.id, tool);
					items.push(tool);
				}
			}
		} else if (message.role === "toolResult" && message.toolCallId) {
			const tool = tools.get(message.toolCallId);
			if (tool) tool.isError = Boolean(message.isError);
		}
	}
	return items;
}

function textOf(result: unknown): string {
	const content = (result as { content?: unknown })?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("");
}

/** Larger files are not sent to the workbench; their changes can't be reviewed. */
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

/**
 * Before pi's edit or write tool touches a file, send what the file holds now
 * (null if it doesn't exist). Runs as a pi extension because `tool_call` fires
 * before the tool does. Bash can change files too; those changes aren't seen.
 */
export function snapshotEdits(
	pi: ExtensionAPI,
	cwd: string,
	send: (event: HydraAgentEvent) => void,
	/** Why edits are blocked right now (read-only mode); undefined when they are not. */
	editBlocked?: () => string | undefined,
): void {
	pi.on("tool_call", (event) => {
		if (!EDIT_TOOLS.has(event.toolName)) return;
		const blocked = editBlocked?.();
		if (blocked) return { block: true, reason: blocked };
		const raw = (event.input as { path?: unknown }).path;
		if (typeof raw !== "string" || !raw) return;
		const path = resolve(cwd, raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
		send({ type: "fileSnapshot", toolCallId: event.toolCallId, ...readSnapshot(path) });
	});
}

/**
 * Shell commands and every tool a package adds (anything but pi's read-only
 * and edit tools): ask the user first (when `approve` says so), then compare
 * workspace snapshots from before and after the call, and send a
 * `fileSnapshot` for each file it changed, so those changes can be reviewed
 * and undone like the edit tool's. Without git, calls run untracked.
 *
 * pi runs package extensions' `tool_call` hooks before this one, so a
 * package that blocks a call (a safety net) wins, and one that rewrites the
 * input has that rewrite reviewed.
 */
export function trackTools(
	pi: ExtensionAPI,
	deps: {
		shadow: ShadowRepo | undefined;
		send: (event: HydraAgentEvent) => void;
		approve?: (toolCallId: string, toolName: string, input: string, signal: AbortSignal | undefined) => Promise<boolean>;
	},
): void {
	const before = new Map<string, Promise<string | undefined>>();
	pi.on("tool_call", async (event, ctx) => {
		if (!isGatedTool(event.toolName, pi.getAllTools().find((t) => t.name === event.toolName))) return;
		const input = describeToolCall(event.toolName, event.input);
		if (deps.approve && !(await deps.approve(event.toolCallId, event.toolName, input, ctx.signal))) {
			const what = SHELL_TOOLS.has(event.toolName) ? "command" : `${event.toolName} call`;
			return { block: true, reason: `The user skipped this ${what}. Do not run it again unless they ask; carry on without it or ask them how to proceed.` };
		}
		if (deps.shadow) {
			// Waited for, so the snapshot is taken before the command starts.
			const tree = deps.shadow.snapshot();
			before.set(event.toolCallId, tree);
			await tree;
		}
		return undefined;
	});
	pi.on("tool_result", async (event) => {
		const tree = before.get(event.toolCallId);
		if (!tree || !deps.shadow) return;
		before.delete(event.toolCallId);
		try {
			const from = await tree;
			const to = await deps.shadow.snapshot();
			if (!from || !to) return;
			for (const change of await deps.shadow.changes(from, to)) {
				deps.send({ type: "fileSnapshot", toolCallId: event.toolCallId, ...change });
			}
		} catch {
			// Untracked: the command's changes stay, only the review misses them.
		}
	});
}

function readSnapshot(path: string): { path: string; before: string | null; tooLarge?: boolean } {
	try {
		if (statSync(path).size > MAX_SNAPSHOT_BYTES) return { path, before: null, tooLarge: true };
		return { path, before: readFileSync(path, "utf8") };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path, before: null };
		return { path, before: null, tooLarge: true };
	}
}

export function translate(event: AgentSessionEvent): HydraAgentEvent | undefined {
	switch (event.type) {
		case "agent_start":
			return { type: "agentStart" };
		case "agent_end":
			return { type: "agentEnd" };
		case "turn_start":
			return { type: "turnStart" };
		case "turn_end":
			return { type: "turnEnd" };
		case "message_update": {
			const e = event.assistantMessageEvent;
			if (e.type === "text_delta") return { type: "textDelta", delta: e.delta };
			if (e.type === "thinking_delta") return { type: "thinkingDelta", delta: e.delta };
			return undefined;
		}
		case "message_end": {
			const m = event.message as { role?: string; stopReason?: string; errorMessage?: string };
			if (m.role !== "assistant") return undefined;
			return { type: "assistantEnd", stopReason: m.stopReason, errorMessage: m.errorMessage && readableError(m.errorMessage) };
		}
		case "tool_execution_start":
			return { type: "toolStart", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
		case "tool_execution_update":
			return {
				type: "toolUpdate",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				text: textOf(event.partialResult),
			};
		case "tool_execution_end":
			return {
				type: "toolEnd",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				isError: event.isError,
				text: textOf(event.result),
			};
		case "queue_update":
			return { type: "queue", steering: [...event.steering], followUp: [...event.followUp] };
		case "auto_retry_start":
			return {
				type: "retry",
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				delayMs: event.delayMs,
				errorMessage: readableError(event.errorMessage),
			};
		case "compaction_start":
			return { type: "compaction", phase: "start", reason: event.reason };
		case "compaction_end":
			return {
				type: "compaction",
				phase: "end",
				reason: event.reason,
				...(event.result ? { tokensBefore: event.result.tokensBefore } : {}),
				...(event.result?.estimatedTokensAfter !== undefined ? { tokensAfter: event.result.estimatedTokensAfter } : {}),
				...(event.aborted ? { aborted: true } : {}),
				...(event.errorMessage ? { error: readableError(event.errorMessage) } : {}),
			};
		default:
			return undefined;
	}
}

/**
 * One running login. pi's flow asks for things through callbacks that return
 * promises; each becomes an event with a promptId, settled by `answer`.
 */
class Login {
	cancelled = false;
	private readonly abort = new AbortController();
	private readonly pending = new Map<string, { resolve: (value: string | undefined) => void; reject: (err: Error) => void }>();
	private nextPrompt = 1;
	/** The sign-in URL, held briefly so a pasted-code prompt that follows can join it. */
	private authEvent: Extract<LoginEvent, { type: "auth" }> | undefined;

	constructor(
		readonly provider: string,
		private readonly emit: (data: LoginEvent) => void,
	) {}

	readonly interaction: AuthInteraction = {
		signal: this.abort.signal,
		notify: (event: AuthEvent) => {
			switch (event.type) {
				case "auth_url":
					// pi asks for a pasted code right after the URL when the flow supports
					// it; that prompt carries the promptId (see "manual_code" below).
					this.authEvent = { type: "auth", url: event.url, instructions: event.instructions };
					queueMicrotask(() => {
						if (this.authEvent) this.emit(this.authEvent);
						this.authEvent = undefined;
					});
					break;
				case "device_code":
					this.emit({ type: "auth", url: event.verificationUri, instructions: `Enter code ${event.userCode}` });
					break;
				case "progress":
				case "info":
					this.emit({ type: "progress", message: event.message });
					break;
			}
		},
		prompt: (prompt: AuthPrompt) => {
			const promptId = this.newPrompt();
			if (prompt.type === "manual_code") {
				const event = this.authEvent;
				this.authEvent = undefined;
				if (event) this.emit({ ...event, promptId });
				else this.emit({ type: "prompt", promptId, message: prompt.message, placeholder: prompt.placeholder });
			} else if (prompt.type === "select") {
				this.emit({ type: "select", promptId, message: prompt.message, options: prompt.options.map(({ id, label }) => ({ id, label })) });
			} else {
				this.emit({ type: "prompt", promptId, message: prompt.message, placeholder: prompt.placeholder });
			}
			// pi cancels a prompt it no longer needs, e.g. a pasted code once the browser callback won.
			prompt.signal?.addEventListener("abort", () => this.pending.get(promptId)?.reject(new Error("Prompt no longer needed")), { once: true });
			return this.wait(promptId).then((v) => v ?? "");
		},
	};

	answer(promptId: string, value: string): void {
		const waiter = this.pending.get(promptId);
		if (!waiter) throw new Error("That login step is no longer waiting for an answer.");
		this.pending.delete(promptId);
		waiter.resolve(value);
	}

	cancel(): void {
		if (this.cancelled) return;
		this.cancelled = true;
		this.abort.abort();
		for (const waiter of this.pending.values()) waiter.reject(new Error("Login cancelled"));
		this.pending.clear();
	}

	private newPrompt(): string {
		return String(this.nextPrompt++);
	}

	private wait(promptId: string): Promise<string | undefined> {
		if (this.cancelled) return Promise.reject(new Error("Login cancelled"));
		return new Promise((resolve, reject) => this.pending.set(promptId, { resolve, reject }));
	}
}
