/**
 * The terminal view: pi's own interactive TUI (`InteractiveMode`) drawing the
 * same `AgentSession` the agent view shows, inside a workbench terminal tab.
 *
 * The host owns the session. This module wraps it in an `AgentSessionRuntime`
 * that can't replace it, runs `InteractiveMode` against a virtual terminal
 * whose bytes travel over the host connection, and takes the process-wide
 * actions pi's CLI does (exit, signals, suspend) away from it. While the view
 * is open the session's extensions get pi's TUI context, so packages can draw
 * custom components, footers and headers; their questions are asked in both
 * views and the first answer wins. Closing the view gives the extensions the
 * agent view's context back. See docs/TERMINAL_VIEW.md.
 */
import {
	type AgentSession,
	AgentSessionRuntime,
	type AgentSessionServices,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	getAgentDir,
	InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { StdinBuffer, type Terminal } from "@earendil-works/pi-tui";

/** Escape sequences as pi-tui's ProcessTerminal writes them. */
const CSI = "\x1b[";

/**
 * A pi-tui `Terminal` with no tty behind it: what pi writes goes to `output`,
 * and what the user types arrives through `input`. Input is split into key
 * sequences and pastes the way ProcessTerminal splits stdin.
 */
export class VirtualTerminal implements Terminal {
	private onInput?: (data: string) => void;
	private onResize?: () => void;
	private buffer?: StdinBuffer;

	constructor(
		private cols: number,
		private rowCount: number,
		private readonly output: (data: string) => void,
	) {}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
		this.buffer = new StdinBuffer({ escapeTimeout: 30 });
		this.buffer.on("data", (sequence) => this.onInput?.(sequence));
		this.buffer.on("paste", (content) => this.onInput?.(`\x1b[200~${content}\x1b[201~`));
		this.output(`${CSI}?2004h`); // bracketed paste
	}

	stop(): void {
		this.output(`${CSI}?2004l`);
		this.buffer?.destroy();
		this.buffer = undefined;
		this.onInput = undefined;
		this.onResize = undefined;
	}

	/** Bytes the user typed in the workbench terminal. */
	input(data: string): void {
		this.buffer?.process(data);
	}

	resize(cols: number, rows: number): void {
		if (cols === this.cols && rows === this.rowCount) return;
		this.cols = cols;
		this.rowCount = rows;
		this.onResize?.();
	}

	async drainInput(): Promise<void> {
		// No tty to drain: keys typed after close never reach the host.
	}

	write(data: string): void {
		this.output(data);
	}

	get columns(): number {
		return this.cols;
	}

	get rows(): number {
		return this.rowCount;
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	moveBy(lines: number): void {
		if (lines > 0) this.output(`${CSI}${lines}B`);
		else if (lines < 0) this.output(`${CSI}${-lines}A`);
	}

	hideCursor(): void {
		this.output(`${CSI}?25l`);
	}

	showCursor(): void {
		this.output(`${CSI}?25h`);
	}

	clearLine(): void {
		this.output(`${CSI}K`);
	}

	clearFromCursor(): void {
		this.output(`${CSI}J`);
	}

	clearScreen(): void {
		this.output(`${CSI}2J${CSI}H`);
	}

	setTitle(title: string): void {
		this.output(`\x1b]0;${title}\x07`);
	}

	setProgress(): void {
		// The workbench shows progress in the agent view.
	}

	setProgramStatus(): void {
		// Same: the agent list shows whether the agent waits on the user.
	}
}

const ONLY_IN_AGENT_VIEW = "Start, resume and fork sessions from Idra's agent view; the terminal view shows the agent it was opened for.";

/**
 * The runtime `InteractiveMode` drives. It holds the host's session and
 * refuses to replace it (`/new`, `/resume`, `/fork`, `/import`): a session
 * created here would be one the host doesn't track, so it would skip Idra's
 * agent list, spend limits and worktrees. Disposing is the host's job too.
 */
export class HostedRuntime extends AgentSessionRuntime {
	constructor(session: AgentSession, agentDir = getAgentDir()) {
		const services: AgentSessionServices = {
			cwd: session.sessionManager.getCwd(),
			agentDir,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		};
		super(session, services, async () => {
			throw new Error(ONLY_IN_AGENT_VIEW);
		});
	}

	override async newSession(): Promise<{ cancelled: boolean }> {
		throw new Error(ONLY_IN_AGENT_VIEW);
	}

	override async switchSession(): Promise<{ cancelled: boolean }> {
		throw new Error(ONLY_IN_AGENT_VIEW);
	}

	override async fork(): Promise<{ cancelled: boolean; selectedText?: string }> {
		throw new Error(ONLY_IN_AGENT_VIEW);
	}

	override async importFromJsonl(): Promise<{ cancelled: boolean }> {
		throw new Error(ONLY_IN_AGENT_VIEW);
	}

	override async dispose(): Promise<void> {
		// The host disposes the session when the agent closes, not when the view does.
	}
}

/**
 * A UI context that asks both views. Questions (select, confirm, input) are
 * shown in pi's TUI and as cards in the agent view; the first answer wins and
 * the other one is dismissed. Notifications, status lines and plain-text
 * widgets show in both. Everything that needs pi's TUI (custom components,
 * footers, headers, editor components, component widgets, `editor`) is the
 * TUI's alone.
 */
export function raceUIContext(tui: ExtensionUIContext, agentView: ExtensionUIContext): ExtensionUIContext {
	const ui = Object.defineProperties({}, Object.getOwnPropertyDescriptors(tui)) as ExtensionUIContext;

	const race = async <T>(opts: ExtensionUIDialogOptions | undefined, ask: (ctx: ExtensionUIContext, opts: ExtensionUIDialogOptions) => Promise<T>): Promise<T> => {
		const abort = new AbortController();
		const onAbort = () => abort.abort();
		if (opts?.signal?.aborted) abort.abort();
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		const both = { ...opts, signal: abort.signal };
		try {
			return await Promise.race([ask(tui, both), ask(agentView, both)]);
		} finally {
			abort.abort();
			opts?.signal?.removeEventListener("abort", onAbort);
		}
	};

	ui.select = (title, options, opts) => race(opts, (ctx, o) => ctx.select(title, options, o));
	ui.confirm = (title, message, opts) => race(opts, (ctx, o) => ctx.confirm(title, message, o));
	ui.input = (title, placeholder, opts) => race(opts, (ctx, o) => ctx.input(title, placeholder, o));
	ui.notify = (message, type) => {
		tui.notify(message, type);
		agentView.notify(message, type);
	};
	ui.setStatus = (key, text) => {
		tui.setStatus(key, text);
		agentView.setStatus(key, text);
	};
	ui.setWidget = ((key: string, content: unknown, options: unknown) => {
		(tui.setWidget as (k: string, c: unknown, o: unknown) => void)(key, content, options);
		if (content === undefined || Array.isArray(content)) agentView.setWidget(key, content as string[] | undefined);
	}) as ExtensionUIContext["setWidget"];
	return ui;
}

/** What the host gives a terminal view. */
export interface TerminalViewOptions {
	session: AgentSession;
	cols: number;
	rows: number;
	/** The agent view's UI context: what the extensions get back on close. */
	agentViewUi: ExtensionUIContext;
	/** Bytes for the workbench terminal. */
	output(data: string): void;
	/** The view ended (Ctrl+D, Ctrl+C twice, /quit, or an error). */
	onExit(): void;
	/** Checked before each prompt typed in the TUI; a returned reason refuses it. */
	beforePrompt?(): Promise<string | undefined>;
	agentDir?: string;
}

/** Private parts of pi's classes the view relies on (pi 1.7). */
interface InteractiveModeInternals {
	registerSignalHandlers(): void;
	getModelScopeNotice(): string | undefined;
	shutdown(): Promise<void>;
	handleFatalRuntimeError(prefix: string, error: unknown): Promise<unknown>;
	emergencyTerminalExit(): void;
	handleCtrlZ(): void;
	handleOpenExternalEditor(): Promise<void>;
	createExtensionUIContext(): ExtensionUIContext;
	getUserInput(): Promise<string>;
	showError(message: string): void;
	showError(message: string): void;
	showStatus(message: string): void;
	stop(fullscreenExitOutput?: string): void;
}

interface AgentSessionInternals {
	_extensionUIContext?: ExtensionUIContext;
	_extensionMode?: string;
	_extensionCommandContextActions?: unknown;
	_extensionAbortHandler?: unknown;
	_extensionShutdownHandler?: unknown;
	_applyExtensionBindings(runner: unknown): void;
	_extensionRunner: unknown;
}

/** One terminal view on one session. Only one may be open in a host at a time: pi's TUI keeps keybindings and theme in module globals. */
export class TerminalView {
	readonly terminal: VirtualTerminal;
	private readonly mode: InteractiveMode;
	private closed = false;
	/** Set while the TUI owns the session's extension UI. */
	private tuiUi?: ExtensionUIContext;

	constructor(private readonly options: TerminalViewOptions) {
		this.terminal = new VirtualTerminal(options.cols, options.rows, options.output);
		const runtime = new HostedRuntime(options.session, options.agentDir);
		this.mode = new InteractiveMode(runtime, { terminal: this.terminal, tuiMode: "regular" });
		this.tame();
	}

	/** Starts the TUI: draws the transcript so far and binds the extensions to it (rerunning their session_start). */
	async start(): Promise<void> {
		// init(), not run(): run() also checks for pi and package updates and prints startup notices.
		await this.mode.init();
		// run()'s loop: init() leaves submitted prompts waiting in getUserInput().
		const mode = this.mode as unknown as InteractiveModeInternals;
		while (!this.closed) {
			const text = await mode.getUserInput();
			if (this.closed) return;
			try {
				const refused = await this.options.beforePrompt?.();
				if (refused) mode.showError(refused);
				else await this.options.session.prompt(text);
			} catch (err) {
				mode.showError(err instanceof Error ? err.message : String(err));
			}
		}
	}

	input(data: string): void {
		if (!this.closed) this.terminal.input(data);
	}

	resize(cols: number, rows: number): void {
		if (!this.closed) this.terminal.resize(cols, rows);
	}

	/**
	 * Asks the user to allow a tool call in the TUI, next to the agent view's
	 * card. Resolves with undefined when `signal` aborts first (the card was answered).
	 */
	async askApproval(toolName: string, command: string, reason: string | undefined, signal: AbortSignal): Promise<boolean | undefined> {
		if (this.closed || !this.tuiUi) return undefined;
		const title = `Allow ${toolName}?\n${command}${reason ? `\n${reason}` : ""}`;
		const answer = await this.tuiUi.select(title, ["Allow", "Deny"], { signal });
		if (signal.aborted || answer === undefined) return undefined;
		return answer === "Allow";
	}

	/** Stops the TUI and gives the extensions the agent view's UI back. The session keeps running. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.tuiUi = undefined;
		(this.mode as unknown as InteractiveModeInternals).stop("transcript");
		this.restoreAgentViewBinding();
		this.options.onExit();
	}

	/**
	 * Puts the agent view's bindings back without rerunning session_start
	 * (which `bindExtensions` would do). Footers and widgets packages gave the
	 * TUI go with it.
	 */
	private restoreAgentViewBinding(): void {
		const session = this.options.session as unknown as AgentSessionInternals;
		session._extensionUIContext = this.options.agentViewUi;
		session._extensionMode = "rpc";
		session._extensionCommandContextActions = undefined;
		session._extensionAbortHandler = undefined;
		session._extensionShutdownHandler = undefined;
		session._applyExtensionBindings(session._extensionRunner);
	}

	/** Takes away what pi's CLI does to its own process: the host serves other agents and windows. */
	private tame(): void {
		const mode = this.mode as unknown as InteractiveModeInternals;
		const createUi = mode.createExtensionUIContext.bind(mode);
		mode.registerSignalHandlers = () => {};
		mode.getModelScopeNotice = () => undefined; // init() would console.log it, onto the host's stdout
		mode.shutdown = async () => this.close();
		mode.emergencyTerminalExit = () => this.close();
		mode.handleCtrlZ = () => mode.showStatus("Suspend is not available in Idra's terminal view.");
		mode.handleOpenExternalEditor = async () => mode.showStatus("The external editor is not available in Idra's terminal view.");
		mode.handleFatalRuntimeError = async (prefix, error) => {
			mode.showError(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
			return { cancelled: true };
		};
		mode.createExtensionUIContext = () => {
			this.tuiUi = createUi();
			return raceUIContext(this.tuiUi, this.options.agentViewUi);
		};
	}
}
