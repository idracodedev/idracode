/**
 * Wire protocol between the Hydra workbench and the Pi Host process.
 *
 * Every message is one JSON value. Over Electron's utilityProcess it is posted
 * on `process.parentPort`; over stdio (dev/smoke tests) it is one JSON object
 * per line. The workbench sends requests; the host answers each with a
 * response carrying the same id and pushes session events in between.
 *
 * Keep this file dependency-free: the workbench side imports it as plain types.
 */

export const PROTOCOL_VERSION = 1;

export interface ModelRef {
	provider: string;
	id: string;
}

/**
 * What the agent may do without asking (see permissions.ts): `readOnly` blocks
 * file edits and asks before shell commands, `ask` asks before shell
 * commands, `auto` lets a reviewer model allow the safe ones, `full` asks
 * nothing.
 */
export type PermissionMode = "readOnly" | "ask" | "auto" | "full";

export interface ModelInfo extends ModelRef {
	name: string;
	reasoning: boolean;
	contextWindow: number;
}

/** A git worktree Hydra made for an agent (see worktrees.ts). */
export interface WorktreeInfo {
	/** Its folder. */
	path: string;
	/** `hydra/<name>`. */
	branch: string;
	/** The branch or commit it started from. */
	base: string;
	/** The project folder it belongs to; its agents are listed there. */
	project: string;
	/** The checkout its work is merged back into. */
	target: string;
}

/** What a worktree holds that its target doesn't yet. */
export interface WorktreeStatus extends WorktreeInfo {
	/** Uncommitted files, relative to the worktree. */
	dirty: string[];
	/** Commits on its branch since `base`. */
	commits: number;
	/** The branch the target checkout has checked out now (what `merge` merges into). */
	into: string;
}

/**
 * How a worktree ends: `merge` its branch into the target and remove both,
 * `keep` the branch and remove the worktree, `discard` both, or `push` the
 * branch for a pull request and keep everything.
 */
export type WorktreeAction = "merge" | "keep" | "discard" | "push";

export interface SessionInfo {
	sessionId: string;
	/** JSONL file under ~/.pi/agent/sessions, or undefined for in-memory sessions. */
	sessionFile: string | undefined;
	cwd: string;
	model: ModelRef | undefined;
	/** Set when the asked-for model was unavailable and another one was used instead. */
	notice?: string;
	/** Set when the agent works in a worktree of its own; `worktree.project` is its project. */
	worktree?: WorktreeInfo;
}

/** An agent open in the host (see `listAgents`). */
export interface LiveSession extends SessionInfo {
	/** Its name (pi's /name) or first message. */
	title: string;
	busy: boolean;
	/** Questions and approvals waiting for the user. */
	waiting: number;
}

/** A folder with saved pi sessions (see `listProjects`). */
export interface SavedProject {
	cwd: string;
	/** ISO date of its newest session. */
	modified: string;
	sessions: number;
}

/**
 * What a project's agents spent, in US dollars at the models' list prices,
 * subagents included (see `projectSpend`). Projects that spent nothing are left out.
 */
export interface ProjectSpend {
	cwd: string;
	/** Billed: leaves out models used through a subscription login. */
	today: number;
	total: number;
	/** At list prices, subscription use included. */
	listToday: number;
	listTotal: number;
}

/** A session pi saved for a project (see `listSessions`). */
export interface SavedSession {
	sessionFile: string;
	id: string;
	/** Set with pi's /name. */
	name: string | undefined;
	firstMessage: string;
	/** ISO date of the last change. */
	modified: string;
	messageCount: number;
	/** True when this host already has it open. */
	open: boolean;
	/** Set for an agent that worked in a worktree of the project. */
	worktree?: WorktreeInfo;
}

/** Where a subagent run or step stands. */
export type SubagentState = "queued" | "running" | "paused" | "done" | "failed" | "stopped";

/** One agent of a background subagent run (see `subagentRuns`). */
export interface SubagentStep {
	index: number;
	agent: string;
	/** pi-subagents' name for the child session: the agent and the start of its task. */
	name?: string;
	state: SubagentState;
	/** `provider/id`. */
	model?: string;
	thinking?: string;
	startedAt?: number;
	updatedAt?: number;
	toolCount?: number;
	/** Tokens it used, in and out. */
	tokens?: number;
	/** What it cost so far, in US dollars at the model's list price. */
	cost?: number;
	error?: string;
	/** Whether `subagentTranscript` can show it. */
	hasTranscript: boolean;
}

/**
 * How Idra decided about a subagent's tool call: still `reviewing` or
 * `waiting` for the user, or `allowed` or `skipped`, and by what: full
 * access, the allow-list, the reviewer model or the user.
 */
export interface ToolReview {
	state: "reviewing" | "waiting" | "allowed" | "skipped";
	by?: "full" | "list" | "reviewer" | "user";
	/** The reviewer's reason. */
	reason?: string;
}

/** A background run of pi-subagents that a session started: one agent, or a chain or parallel group. */
export interface SubagentRun {
	id: string;
	/** "single", "chain", "parallel", ... */
	mode: string;
	state: SubagentState;
	startedAt: number;
	updatedAt: number;
	steps: SubagentStep[];
}

/** A past turn, enough to redraw a resumed session's transcript. */
/** A session opened or re-attached, with what the workbench needs to draw it. */
export interface OpenedSession extends SessionInfo {
	history: HistoryItem[];
	/** Whether the agent is working right now; its progress keeps arriving as events. */
	busy?: boolean;
	/** `approvalRequest` and `uiRequest` events still waiting for an answer, oldest first. */
	pending?: HydraAgentEvent[];
}

export type HistoryItem =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	/** `review` is set on a subagent's tool calls that went through Idra's permissions. */
	| { kind: "tool"; toolCallId: string; toolName: string; args: unknown; isError: boolean; review?: ToolReview }
	/** Earlier messages were summarized here; `tokensBefore` is how full the context was. */
	| { kind: "compaction"; tokensBefore: number };

/** A span of code the user pasted into the composer, shown there as `@path:start-end`. */
export interface CodeReference {
	/** Workspace-relative when the file is in the workspace, else absolute. */
	path: string;
	/** 1-based, inclusive. */
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
}

/** What the user is looking at in the editor when they send a message. */
export interface EditorContext {
	/** The active file, workspace-relative when possible. */
	file: string;
	language?: string;
	/** 1-based cursor line. */
	cursorLine: number;
	/** The selection, when there is one (1-based, inclusive). Text is capped by the workbench. */
	selection?: { startLine: number; endLine: number; text: string };
	/** First and last line visible on screen. */
	visible?: { startLine: number; endLine: number };
	/** Other files open in editor tabs, most recent first. */
	openFiles?: string[];
}

/** Extra context sent with a prompt. The host adds it to the message the model sees, not to the transcript. */
export interface PromptContext {
	editor?: EditorContext;
	references?: CodeReference[];
}

/** Where a provider's credentials come from, as pi resolves them. */
export type ProviderAuth =
	/** A key Hydra keeps in the OS keychain and hands to pi in memory. */
	| "hydra"
	/** A key or subscription login stored by the pi CLI in ~/.pi/agent/auth.json. */
	| "pi"
	/** An environment variable such as ANTHROPIC_API_KEY. */
	| "environment"
	/** A key from models.json or a custom provider. */
	| "config"
	| "none";

export interface ProviderInfo {
	provider: string;
	/** Human name, e.g. "Anthropic". */
	name: string;
	models: number;
	auth: ProviderAuth;
	/** For "environment", the variable name; for "pi", whether it is an OAuth login. */
	detail?: string;
	/** Set when pi can sign in to this provider with a subscription (OAuth); the login's name. */
	login?: string;
}

export type PackageScope = "user" | "project";

export interface PackageInfo {
	/** As written in settings.json: `npm:name`, a git URL, or a local path. */
	source: string;
	scope: PackageScope;
	/** False when pi has not installed it yet (it will on the next session). */
	installed: boolean;
	installedPath?: string;
	/** True when settings.json narrows which resources load from it. */
	filtered: boolean;
}

export interface PackageSearchResult {
	name: string;
	version: string;
	description: string;
	date: string | undefined;
	url: string | undefined;
}

/** One file or item of an agent's harness, as the Harness view lists it. */
export interface HarnessItem {
	name: string;
	/** The file that defines it; undefined for built-ins. */
	path?: string;
	description?: string;
	/** Estimated tokens it adds to every request (tools, skills); see `HarnessBudget`. */
	tokens?: number;
	/** Where it comes from: `builtin`, `user` (~/.pi/agent), `project` (.pi), a package source, or `idra`. */
	source: string;
}

export interface HarnessTool extends HarnessItem {
	/** Declared to the model (pi's active tools). */
	active: boolean;
}

/**
 * Estimated tokens (four characters a token, like pi) the harness sends with
 * every request. `systemPrompt` is `base` + `append` + `context` + `skills`;
 * `total` adds the declarations of the active tools.
 */
export interface HarnessBudget {
	total: number;
	systemPrompt: number;
	/** pi's prompt (or SYSTEM.md), tool snippets, guidelines and the date and folder. */
	base: number;
	/** APPEND_SYSTEM.md files. */
	append: number;
	/** AGENTS.md / CLAUDE.md files. */
	context: number;
	/** The list of skills; 0 when the agent cannot read skill files. */
	skills: number;
	/** The active tools' declarations. */
	tools: number;
	/** The model's context window, when known. */
	contextWindow?: number;
}

/** Whose defaults: the user's (`~/.pi/agent`) or the project's (`.pi`). */
export type DefaultsScope = "user" | "project";

/** Everything that decides how one agent behaves (see `harness`). */
export interface HarnessInfo {
	sessionId: string;
	cwd: string;
	agentDir: string;
	/** The system prompt the next turn sends. */
	systemPrompt: string;
	/** A SYSTEM.md that replaces pi's default prompt, and APPEND_SYSTEM.md files added to it. */
	systemPromptFiles: string[];
	/** AGENTS.md / CLAUDE.md files pi put in the context, outermost first. */
	contextFiles: string[];
	/** Estimated tokens of each system prompt and context file, by path. */
	fileTokens: Record<string, number>;
	/** What the harness costs every request, before any message. */
	budget: HarnessBudget;
	tools: HarnessTool[];
	extensions: HarnessItem[];
	skills: HarnessItem[];
	prompts: HarnessItem[];
	/** pi's settings files and models.json; they may not exist yet. */
	settingsFiles: { user: string; project: string; models: string };
	/** Extensions that failed to load and resources pi skipped. */
	problems: string[];
	/** The `defaultTools` setting of the user's and the project's settings; undefined when unset. */
	defaultTools: { user?: string[]; project?: string[] };
	/** Whether a request was sent yet (see `lastRequest`). */
	hasRequest: boolean;
	busy: boolean;
}

/** The last request an agent sent to its model provider. */
export interface ProviderRequestInfo {
	/** ISO date. */
	at: string;
	model?: ModelRef;
	/** The provider's request body, pretty-printed. Very long strings are cut. */
	json: string;
}

export type HostRequest =
	| { id: number; method: "hello" }
	/** BYOK: hand a key to pi for this process only. `null` removes it. Never written to disk by the host. */
	| { id: number; method: "setApiKey"; params: { provider: string; apiKey: string | null } }
	| { id: number; method: "listModels"; params?: { onlyWithKeys?: boolean } }
	| {
			id: number;
			method: "createSession";
			/**
			 * `worktree`: run the agent in a new git worktree of `cwd`'s repository
			 * (on branch `hydra/<name>`) instead of in `cwd` itself.
			 */
			params: { cwd: string; model?: ModelRef; persist?: boolean; worktree?: boolean | { name?: string } };
	  }
	| {
			id: number;
			method: "prompt";
			params: { sessionId: string; text: string; whileBusy?: "steer" | "followUp"; context?: PromptContext };
	  }
	| { id: number; method: "abort"; params: { sessionId: string } }
	/**
	 * What the agent may do without asking, for every session. `allowed`:
	 * commands that never ask (see permissions.ts). `reviewModel`: the model
	 * that reviews commands in `auto` mode; the session's own model when unset.
	 * Defaults to `full` with nothing allowed.
	 */
	| { id: number; method: "setPermissions"; params: { mode: PermissionMode; allowed?: string[]; reviewModel?: ModelRef } }
	/** The answer to an `approvalRequest`. */
	| { id: number; method: "answerApproval"; params: { sessionId: string; toolCallId: string; allow: boolean } }
	/** The answer to a `uiRequest`; no `value` means the user cancelled. */
	| { id: number; method: "answerUi"; params: { sessionId: string; requestId: string; value?: string | boolean } }
	| { id: number; method: "disposeSession"; params: { sessionId: string } }
	/** Switch a running session to another model; later turns use it. */
	| { id: number; method: "setModel"; params: { sessionId: string; model: ModelRef } }
	/** The background subagent runs a session started, oldest first. */
	| { id: number; method: "subagentRuns"; params: { sessionId: string } }
	/** What one subagent of a run has said and done so far. */
	| { id: number; method: "subagentTranscript"; params: { sessionId: string; runId: string; step: number } }
	/** Sessions pi saved for `cwd`, newest first. */
	| { id: number; method: "listSessions"; params: { cwd: string } }
	/** Every agent open in this host, in any project and for any window. */
	| { id: number; method: "listAgents" }
	/** Folders pi has saved sessions for, newest first. */
	| { id: number; method: "listProjects" }
	/** What agents spent per project, worktrees included, from every saved session. */
	| { id: number; method: "projectSpend" }
	/** Resume a saved session; returns its transcript so far. */
	| { id: number; method: "openSession"; params: { sessionFile: string } }
	/**
	 * Show a session that is still open in the host again (one the workbench
	 * switched away from): its transcript so far, and the questions it is
	 * still waiting on, to be shown again.
	 */
	| { id: number; method: "attachSession"; params: { sessionId: string } }
	/**
	 * Open pi's own TUI on a running session (the terminal view). Its output
	 * arrives as `terminal` events; one terminal view may be open at a time.
	 */
	| { id: number; method: "openTerminal"; params: { sessionId: string; cols: number; rows: number } }
	/** Keys and pastes the user typed into the terminal view. */
	| { id: number; method: "terminalInput"; params: { terminalId: string; data: string } }
	| { id: number; method: "terminalResize"; params: { terminalId: string; cols: number; rows: number } }
	/** Close the terminal view; the session keeps running in the agent view. */
	| { id: number; method: "closeTerminal"; params: { terminalId: string } }
	| { id: number; method: "listProviders" }
	/** Sign out of a provider the pi CLI logged in to (edits auth.json). */
	| { id: number; method: "removePiLogin"; params: { provider: string } }
	/** `cwd` selects the project for project-scoped packages. */
	| { id: number; method: "listPackages"; params: { cwd?: string } }
	| { id: number; method: "installPackage"; params: { source: string; scope: PackageScope; cwd?: string } }
	| { id: number; method: "removePackage"; params: { source: string; scope: PackageScope; cwd?: string } }
	/** Update one package, or every package when `source` is omitted. */
	| { id: number; method: "updatePackages"; params: { source?: string; cwd?: string } }
	/** Search npm for packages tagged `pi-package`. */
	| { id: number; method: "searchPackages"; params: { query?: string; size?: number } }
	/**
	 * Start a subscription (OAuth) login, the same flow as pi's /login. Returns at
	 * once; the flow continues as `login` events. The credentials land in auth.json.
	 */
	| { id: number; method: "startLogin"; params: { provider: string } }
	/** Answer a login's `prompt`, `select` or `auth` (pasted code) step. `null` cancels the login. */
	| { id: number; method: "answerLogin"; params: { loginId: string; promptId: string; value: string | null } }
	| { id: number; method: "cancelLogin"; params: { loginId: string } }
	/**
	 * One completion outside any agent session, for inline edits (Cmd+K) and
	 * autocomplete. Without `model`, pi's default model is used. `requestId`
	 * lets `cancelComplete` stop it. Reasoning models get no `temperature` and
	 * think as little as they can.
	 */
	| {
			id: number;
			method: "complete";
			params: {
				requestId?: string;
				model?: ModelRef;
				system: string;
				prompt: string;
				maxTokens?: number;
				temperature?: number;
				/** Stop once the answer contains this (it is kept), without waiting for the model to finish. */
				stopAfter?: string;
				/** Stop once the answer has this many lines. */
				maxLines?: number;
				/**
				 * The code around the cursor, for models with a fill-in-the-middle
				 * endpoint (Codestral, DeepSeek). Those answer with the text that goes
				 * between the two, and the result has `fim: true`; others get `prompt`.
				 */
				fim?: { prefix: string; suffix: string; maxLines?: number };
			};
	  }
	| { id: number; method: "cancelComplete"; params: { requestId: string } }
	/** Whether `cwd` is in a git repository with a commit (so an agent can get a worktree there). */
	| { id: number; method: "gitInfo"; params: { cwd: string } }
	/** Hydra's worktrees that exist now, of `project` or of all projects. */
	| { id: number; method: "listWorktrees"; params: { project?: string } }
	| { id: number; method: "worktreeStatus"; params: { path: string } }
	/**
	 * End a worktree (see `WorktreeAction`). Uncommitted work is committed to
	 * its branch first with `message`, except on `discard`. Fails while an
	 * agent still works in it, unless `closeAgents`.
	 */
	| { id: number; method: "finishWorktree"; params: { path: string; action: WorktreeAction; message?: string; closeAgents?: boolean } }
	/** What decides how an agent behaves: prompt, context files, tools, extensions, skills. */
	| { id: number; method: "harness"; params: { sessionId: string } }
	/** Which tools are declared to the model, from the next turn on. */
	| { id: number; method: "setTools"; params: { sessionId: string; active: string[] } }
	/**
	 * Load settings, context files, extensions, skills and prompts again (pi's
	 * /reload), keeping the conversation. Fails while the agent is working.
	 */
	| { id: number; method: "reloadHarness"; params: { sessionId: string } }
	/** Saves the tools switched on now as the user's or project's `defaultTools`. */
	| { id: number; method: "saveDefaultTools"; params: { sessionId: string; scope: DefaultsScope } }
	/** The request body of the agent's last model call, if it made one. */
	| { id: number; method: "lastRequest"; params: { sessionId: string } }
	/** What the agent has cost so far and how full its context is. */
	| { id: number; method: "usage"; params: { sessionId: string } }
	/**
	 * Summarizes the conversation so far to free up context (pi's /compact).
	 * Stops the agent first if it is working. `instructions` says what the
	 * summary should keep. Progress also arrives as `compaction` events.
	 */
	| { id: number; method: "compact"; params: { sessionId: string; instructions?: string } }
	/** Turns pi's automatic compaction on or off, in the user's pi settings. */
	| { id: number; method: "setAutoCompaction"; params: { sessionId: string; enabled: boolean } }
	/**
	 * Spending limits for every session; see `SpendLimits`. Messages past a
	 * limit are refused, and a working agent that goes over it is stopped.
	 */
	| { id: number; method: "setSpendLimits"; params: SpendLimits }
	/** Lets an agent that hit its own limit spend one more `perAgent` amount. */
	| { id: number; method: "allowMoreSpend"; params: { sessionId: string } };

/**
 * In US dollars at the models' list prices; unset or 0 is no limit. Models
 * used through a subscription login don't count. `perDay` counts every pi
 * session saved today, including those run from the terminal.
 */
export interface SpendLimits {
	perAgent?: number;
	perDay?: number;
}

/** A limit was reached. `stopped`: work was stopped or a stop was requested (otherwise a message was refused). */
export interface SpendLimitHit {
	scope: "agent" | "day";
	spent: number;
	limit: number;
	stopped: boolean;
	/** pi-subagents accepted a request to stop background runs. */
	background?: true;
}

export type HostMethod = HostRequest["method"];

/** The params object for a method, or `undefined` for methods that take none. */
export type HostParams<M extends HostMethod> =
	Extract<HostRequest, { method: M }> extends { params?: infer P } ? P : undefined;

export interface HostResults {
	hello: { protocol: number; piVersion: string; agentDir: string };
	setApiKey: Record<string, never>;
	listModels: { models: ModelInfo[] };
	createSession: SessionInfo;
	/** Resolves once pi accepted (or queued) the prompt; progress arrives as events. */
	prompt: { accepted: boolean; blocked?: "spendLimit" };
	abort: Record<string, never>;
	setPermissions: Record<string, never>;
	answerApproval: Record<string, never>;
	answerUi: Record<string, never>;
	disposeSession: Record<string, never>;
	setModel: SessionInfo;
	subagentRuns: { runs: SubagentRun[] };
	subagentTranscript: { history: HistoryItem[] };
	listSessions: { sessions: SavedSession[] };
	listAgents: { agents: LiveSession[] };
	listProjects: { projects: SavedProject[] };
	projectSpend: { projects: ProjectSpend[] };
	openSession: OpenedSession;
	attachSession: OpenedSession;
	openTerminal: { terminalId: string };
	terminalInput: Record<string, never>;
	terminalResize: Record<string, never>;
	closeTerminal: Record<string, never>;
	listProviders: { providers: ProviderInfo[] };
	removePiLogin: Record<string, never>;
	listPackages: { packages: PackageInfo[]; agentDir: string };
	installPackage: Record<string, never>;
	removePackage: { removed: boolean };
	updatePackages: Record<string, never>;
	searchPackages: { results: PackageSearchResult[] };
	startLogin: { loginId: string };
	answerLogin: Record<string, never>;
	cancelLogin: Record<string, never>;
	complete: { text: string; model: ModelRef; fim?: boolean };
	cancelComplete: Record<string, never>;
	gitInfo: { repo: boolean; branch?: string };
	listWorktrees: { worktrees: WorktreeInfo[] };
	worktreeStatus: WorktreeStatus;
	/** `url`: where to open the pull request, after `push`. */
	finishWorktree: { summary: string; url?: string };
	harness: HarnessInfo;
	setTools: HarnessInfo;
	reloadHarness: HarnessInfo;
	saveDefaultTools: HarnessInfo;
	lastRequest: { request?: ProviderRequestInfo };
	usage: SessionUsage;
	compact: { tokensBefore: number; tokensAfter?: number };
	setAutoCompaction: Record<string, never>;
	setSpendLimits: Record<string, never>;
	allowMoreSpend: Record<string, never>;
}

/**
 * What an agent has used so far, from pi's session stats. `cost` is in US
 * dollars at the model's list prices (0 for free models; with a
 * subscription login nothing is billed per token).
 */
export interface SessionUsage {
	cost: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	/** Whether the model is used through a subscription login rather than an API key. */
	subscription: boolean;
	/** How full the context is; `tokens` is null when unknown (right after a compaction). */
	context?: { tokens: number | null; window: number; percent: number | null };
	/** Whether pi compacts on its own when the context gets full. */
	autoCompaction: boolean;
	/** What its subagents cost, at list prices; not part of `cost`. */
	subagentCost: number;
	/**
	 * Spend against the limits that are set, subagents included, leaving out
	 * subscription use. They are checked after each model reply.
	 */
	limits?: { agent?: { spent: number; limit: number }; day?: { spent: number; limit: number } };
}

export type HostResponse =
	| { id: number; ok: true; result: HostResults[HostMethod] }
	| { id: number; ok: false; error: string };

/**
 * A slimmed, serializable view of pi's AgentSessionEvent. The workbench should
 * not depend on pi's internal message shapes, so the host translates.
 */
export type HydraAgentEvent =
	| { type: "agentStart" }
	/** A prompt the agent view did not send: one typed in the terminal view. */
	| { type: "userMessage"; text: string }
	| { type: "agentEnd" }
	| { type: "turnStart" }
	| { type: "turnEnd" }
	| { type: "textDelta"; delta: string }
	| { type: "thinkingDelta"; delta: string }
	| { type: "toolStart"; toolCallId: string; toolName: string; args: unknown }
	| { type: "toolUpdate"; toolCallId: string; toolName: string; text: string }
	| { type: "toolEnd"; toolCallId: string; toolName: string; isError: boolean; text: string }
	| { type: "assistantEnd"; stopReason: string | undefined; errorMessage: string | undefined }
	| { type: "queue"; steering: string[]; followUp: string[] }
	| { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	/** A spending limit was reached; see `SpendLimitHit`. */
	| ({ type: "spendLimit" } & SpendLimitHit)
	/**
	 * `reason`: manual, threshold (the context got full) or overflow (the
	 * model refused a request that was too long). On `end`, `tokensBefore`
	 * is set when it succeeded, `error` when it failed.
	 */
	| {
			type: "compaction";
			phase: "start" | "end";
			reason: string;
			tokensBefore?: number;
			tokensAfter?: number;
			aborted?: boolean;
			error?: string;
	  }
	/**
	 * The agent wants to run a shell command, or a tool a pi package added,
	 * and waits for `answerApproval` (in every permission mode but `full`).
	 * `command` is the shell command, or the tool's input as JSON. Stopping
	 * the agent declines it. In `auto` mode, `reason` says why the reviewer
	 * model wants the user's OK.
	 */
	| { type: "approvalRequest"; toolCallId: string; toolName: string; command: string; reason?: string; subagent?: boolean }
	/** An `approvalRequest` the user didn't answer is moot: the call was stopped. */
	| { type: "approvalDismiss"; toolCallId: string }
	/**
	 * A subagent's tool call finished. Its id (`subagent:…`) is not in the transcript;
	 * its `fileSnapshot`s are, so their changes can be shown now.
	 */
	| { type: "subagentToolEnd"; toolCallId: string }
	/** In `auto` mode, the reviewer model is looking at a tool call (`reviewing`) or let it run (`allowed`). */
	| { type: "commandReview"; toolCallId: string; state: "reviewing" | "allowed"; reason?: string }
	/**
	 * A file as it was right before the agent changed it, so the workbench can
	 * show and undo what the agent did. Edit and write tools send it before
	 * they run; shell commands after, for each file they changed. `before` is
	 * null when the file did not exist; `tooLarge` means the content was left out.
	 */
	| { type: "fileSnapshot"; toolCallId: string; path: string; before: string | null; tooLarge?: boolean }
	/**
	 * A pi package asks the user something (`ctx.ui`) and waits for
	 * `answerUi`. `confirm` answers true or false, `select` one of `options`,
	 * `input` and `editor` a string (`editor` is multi-line, starting from
	 * `prefill`). After `timeout` ms the package stops waiting.
	 */
	| {
			type: "uiRequest";
			requestId: string;
			kind: UiRequestKind;
			title: string;
			message?: string;
			options?: string[];
			placeholder?: string;
			prefill?: string;
			timeout?: number;
	  }
	/** The package stopped waiting for a `uiRequest` (timeout, stop, session closed): drop the question. */
	| { type: "uiDismiss"; requestId: string }
	/** A package's notification. */
	| { type: "uiNotify"; message: string; level: "info" | "warning" | "error" }
	/** A package's status line under `key`; no `text` clears it. */
	| { type: "uiStatus"; key: string; text?: string }
	/** Lines a package shows under `key` near the message box; no `lines` clears them. */
	| { type: "uiWidget"; key: string; lines?: string[] }
	/** A package puts `text` in the message box. */
	| { type: "uiEditorText"; text: string }
	/** The agent sent a request to its model; `lastRequest` has it. */
	| { type: "providerRequest" }
	/** The agent's harness changed (tools switched, reloaded). */
	| { type: "harnessChanged" };

export type UiRequestKind = "confirm" | "select" | "input" | "editor";

export interface SessionEventMessage {
	event: "session";
	sessionId: string;
	data: HydraAgentEvent;
}

/** Progress from pi's package manager while installing, removing or updating. */
export type PackageProgress = PackageEventMessage["data"];

export interface PackageEventMessage {
	event: "package";
	data: {
		type: "start" | "progress" | "complete" | "error" | "result";
		action: "install" | "remove" | "update" | "clone" | "pull";
		source: string;
		message?: string;
	};
}

/** One step of a subscription login. Steps with a `promptId` wait for `answerLogin`. */
export type LoginEvent =
	/**
	 * Open `url` in a browser. When `promptId` is set the user may instead paste
	 * the code or final redirect URL (for a browser on another machine).
	 */
	| { type: "auth"; url: string; instructions?: string; promptId?: string }
	| { type: "prompt"; promptId: string; message: string; placeholder?: string; allowEmpty?: boolean }
	| { type: "select"; promptId: string; message: string; options: { id: string; label: string }[] }
	| { type: "progress"; message: string }
	| { type: "done" }
	| { type: "cancelled" }
	| { type: "error"; message: string };

export interface LoginEventMessage {
	event: "login";
	loginId: string;
	provider: string;
	data: LoginEvent;
}

/** Agents were opened or closed; windows refresh their lists with `listAgents`. */
export interface AgentsEventMessage {
	event: "agents";
}

/** Output of a terminal view, or its end (`exit`). */
export interface TerminalEventMessage {
	event: "terminal";
	terminalId: string;
	data: { type: "output"; data: string } | { type: "exit" };
}

export type HostEventMessage = SessionEventMessage | PackageEventMessage | LoginEventMessage | AgentsEventMessage | TerminalEventMessage;

export type HostMessage = HostResponse | HostEventMessage;

export function isRequest(value: unknown): value is HostRequest {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { id?: unknown }).id === "number" &&
		typeof (value as { method?: unknown }).method === "string"
	);
}
