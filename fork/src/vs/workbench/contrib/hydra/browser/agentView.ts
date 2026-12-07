/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/agentView.css';
import { $, addDisposableListener, append, clearNode, EventType, getWindow } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { fromNow } from '../../../../base/common/date.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { basename, dirname } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IHydraAgentChanges } from './agentChanges.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { CodeReference, HistoryItem, HydraAgentEvent, IPiHostService, ModelRef, PromptContext, SavedSession, SessionInfo, SessionUsage, SpendLimitHit } from '../../../../platform/hydra/common/piHost.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { activeCodeEditor, CopiedCodeTracker, currentEditorContext, referenceLabel, resolveReferences } from './editorContext.js';
import { PromptInput, renderWithPills } from './promptInput.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { StreamingMarkdown } from './agentProse.js';
import { HydraCommands, HydraSettings } from './hydra.js';
import { parseModelSetting } from './modelSetting.js';
import { commandPrefix, isShellTool, TOOL_ENTRY } from './commandApproval.js';
import { permissionModeInfo } from './permissionModes.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { PackageStatusStrip, QuestionCard, stripAnsi, UiAnswer, UiRequest } from './packageUi.js';
import { AgentTabs, shortTitle } from './agentTabs.js';
import { describeArgs, pathArg, sameSubagent, SubagentRef, SubagentSidebar, SubagentTranscript, SubagentWaitingNotice } from './agentSubagents.js';
import { IActivityService, NumberBadge } from '../../../services/activity/common/activity.js';
import { IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { INotificationHandle } from '../../../../platform/notification/common/notification.js';
import { LiveSession, OpenedSession } from '../../../../platform/hydra/common/piHost.js';
import { IHydraAgents, isOpenSavedSession, visibleSavedSessions } from './hydraAgents.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { branchLabel, finishWorktree, projectOf } from './worktrees.js';
import { FILE_LINK_CLASS, fileLinkTarget, FileLinkResolver, fileRefOf, openFileRef, parseFileRef, wantsFullEditor } from './fileLinks.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { formatCost, formatLimit, formatTokens, percent } from './usageFormat.js';

/** The agent a window shows, so a reload shows it again. */
const CURRENT_AGENT_KEY = 'hydra.agent.current';

/** pi-subagents' tool; its calls start and finish runs. */
const SUBAGENT_TOOL = 'subagent';
/** pi-subagents' widgets for RPC hosts: run status, and replies to inspect requests. Not for people. */
const SUBAGENT_WIDGETS = new Set(['subagent-async', 'subagent-inspect']);
const SUBAGENT_POLL_MS = 2000;

/** The host's prefix for a subagent's tool call ids. */
const SUBAGENT_CALL_PREFIX = 'subagent:';

/** An event about a subagent's tool call: its review, its approval card, or its end. */
function isSubagentCallEvent(event: HydraAgentEvent): boolean {
	switch (event.type) {
		case 'commandReview':
		case 'approvalRequest':
		case 'approvalDismiss':
		case 'subagentToolEnd':
			return event.toolCallId.startsWith(SUBAGENT_CALL_PREFIX);
		default:
			return false;
	}
}
/** Below this width the subagent list goes above the transcript instead of beside it. */
const NARROW_SPLIT = 560;

export class AgentViewPane extends ViewPane {

	static readonly ID = 'hydra.agentView';

	private transcript!: HTMLElement;
	private input!: PromptInput;
	private modelLabel!: HTMLElement;
	private modeButton!: HTMLButtonElement;
	private stopButton!: HTMLButtonElement;
	/** What the open agent has cost and how full its context is, in the bar above the chat. */
	private usage!: HTMLElement;
	private usageScheduler: RunOnceScheduler | undefined;
	/** The last usage shown, for the context menu's auto-compaction toggle. */
	private lastUsage: SessionUsage | undefined;
	/** The host stopped the agent for a spending limit; skip the plain "Stopped." */
	private spendStopped = false;
	/** "Compacting context…", until the compaction ends. */
	private compactingNotice: HTMLElement | undefined;

	private _session: SessionInfo | undefined;
	/** The agent shown; the Harness view follows it. */
	private get session(): SessionInfo | undefined {
		return this._session;
	}
	private set session(value: SessionInfo | undefined) {
		this._session = value;
		this.hydraAgents.setFocused(value);
		this.usageScheduler?.schedule(0);
	}
	/** Provider display names from pi ("OpenAI Codex"), for the model label. */
	private readonly providerNames = new Map<string, string>();
	private busy = false;
	/** "Working · 12s" above the composer while the agent runs, and the view's progress bar. */
	private working!: HTMLElement;
	private busySince = 0;
	private readonly workingTimer = this._register(new MutableDisposable());
	private readonly workingProgress = this._register(new MutableDisposable());
	private prose: StreamingMarkdown | undefined;
	private fileLinks!: FileLinkResolver;
	/** Rendered markdown in the transcript; cleared with it. */
	private readonly transcriptStore = this._register(new DisposableStore());
	private readonly recentStore = this._register(new DisposableStore());
	private steps: HTMLElement | undefined;
	private readonly stepRows = new Map<string, HTMLElement>();
	/** Code pasted into the composer as `@path:lines`, by label, as it was when copied. */
	private readonly pasted = new Map<string, CodeReference>();
	/** Whether the next message tells the agent what is open in the editor. */
	private sendEditorContext = true;
	private contextChip!: HTMLButtonElement;
	private copies!: CopiedCodeTracker;
	/** Messages sent in this session so far; snapshots are filed under the message they belong to. */
	private turn = 0;
	/** Files the running tools are changing, by tool call. */
	private readonly snapshotPaths = new Map<string, URI[]>();
	/** Shell commands waiting for Run or Skip, by tool call. */
	private readonly approvals = new Map<string, HTMLElement>();
	/** Package questions (`ctx.ui`) waiting for an answer, by request id. */
	private readonly questions = new Map<string, QuestionCard>();
	private packageStrip!: PackageStatusStrip;
	private changesPanel!: HTMLElement;
	private readonly changesStore = this._register(new DisposableStore());
	private changesCollapsed = false;
	private renderChangesScheduler!: RunOnceScheduler;
	private tabs!: AgentTabs;
	/** The open agent and the background subagents it started, beside the transcript. */
	private subagents!: SubagentSidebar;
	private subagentView!: SubagentTranscript;
	/** The subagent shown in place of the transcript; undefined shows the conversation. */
	private shownSubagent: SubagentRef | undefined;
	private subagentScheduler!: RunOnceScheduler;
	/** Rereads the runs while one works: their files change without an event for every step. */
	private readonly subagentPoll = this._register(new MutableDisposable());
	private split!: HTMLElement;
	/** While a subagent is shown: the main conversation has a question for the user. */
	private waitingNotice!: SubagentWaitingNotice;
	private projectChip!: HTMLButtonElement;
	/** The project the next new agent runs in, when the user picked one. */
	private draftCwd: string | undefined;
	/** "Own worktree" for a new agent, or the branch of the open agent's worktree. */
	private worktreeChip!: HTMLButtonElement;
	/** Whether the next new agent gets its own worktree; undefined asks on send (`idra.agent.worktree: ask`). */
	private worktreeChoice: boolean | undefined;
	/** Whether each project is a git repository with a commit, so it can have worktrees. */
	private readonly repos = new Map<string, Promise<boolean>>();
	/** Bumps on every recent-list render; a stale fetch must not draw over a newer one. */
	private recentRender = 0;
	private readonly badge = this._register(new MutableDisposable<IDisposable>());
	/** "An agent needs you" notifications, by session, closed once it is shown. */
	private readonly askNotices = new Map<string, INotificationHandle>();

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiHostService private readonly piHost: IPiHostService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IPathService private readonly pathService: IPathService,
		@ICommandService private readonly commands: ICommandService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
		@IEditorService private readonly editorService: IEditorService,
		@IFileService private readonly fileService: IFileService,
		@IModelService private readonly modelService: IModelService,
		@IHydraAgentChanges private readonly changes: IHydraAgentChanges,
		@IDialogService private readonly dialogService: IDialogService,
		@ILabelService private readonly labelService: ILabelService,
		@INotificationService private readonly notificationService: INotificationService,
		@IActivityService private readonly activityService: IActivityService,
		@IHydraAgents private readonly hydraAgents: IHydraAgents,
		@IStorageService private readonly storage: IStorageService,
		@IHostService private readonly hostService: IHostService,
		@IWorkbenchLayoutService private readonly workbenchLayout: IWorkbenchLayoutService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		const root = append(container, $('.hydra-agent'));
		this.tabs = this._register(new AgentTabs(
			append(root, $('.hydra-agent-tabs')),
			() => new Set(this.tabs.listed.map(a => projectOf(a.info))).size > 1,
			agent => this.configurationService.getValue<string>(HydraSettings.agentScope) !== 'openProjects' || this.hydraAgents.isOpenHere(projectOf(agent.info)),
		));
		this._register(this.tabs.onDidShowHidden(() => void this.commands.executeCommand(HydraCommands.showProjects)));
		this._register(this.tabs.onDidSelect(id => id ? void this.switchTo(id) : this.input.focus()));
		this._register(this.tabs.onDidClose(id => void this.closeAgent(id)));
		this._register(this.tabs.onDidChange(() => {
			this.updateBadge();
			this.updateMainRow();
		}));
		// The agent's settings and what it uses, above the chat; the composer keeps what goes with a message.
		const bar = append(root, $('.hydra-agent-bar', { role: 'toolbar', 'aria-label': localize('hydra.agentBar', "Agent settings") }));
		this.split = append(root, $('.hydra-agent-split'));
		this.subagents = this._register(new SubagentSidebar(append(this.split, $('.hydra-subagents'))));
		this._register(this.subagents.onDidSelect(ref => void this.showSubagent(ref)));
		this.transcript = append(this.split, $('.hydra-transcript', { role: 'log', 'aria-live': 'polite' }));
		this.fileLinks = new FileLinkResolver(this.fileService);
		this._register(addDisposableListener(this.transcript, EventType.CLICK, e => this.onFileLink(e)));
		this._register(addDisposableListener(this.transcript, EventType.KEY_DOWN, e => {
			if (e.key === 'Enter') {
				this.onFileLink(e);
			}
		}));
		this.subagentView = this._register(this.instantiationService.createInstance(SubagentTranscript, append(this.split, $('.hydra-transcript.hydra-subagent-transcript', { role: 'log' })), {
			onLink: (href: string) => void this.openLink(href),
			transformLink: (href: string) => {
				const cwd = this.linkCwd();
				return cwd ? fileLinkTarget(href, cwd) : href;
			},
			afterRender: (element: HTMLElement) => {
				const cwd = this.linkCwd();
				if (cwd) {
					this.fileLinks.linkify(element, cwd);
				}
			},
			linkifyPath: (target: HTMLElement, path: string) => {
				const cwd = this.linkCwd();
				if (cwd) {
					this.fileLinks.linkifyPath(target, path, cwd);
				}
			},
		}));
		this.subagentView.element.hidden = true;
		this._register(addDisposableListener(this.subagentView.element, EventType.CLICK, e => this.onFileLink(e)));
		this.subagentScheduler = this._register(new RunOnceScheduler(() => void this.refreshSubagents(), 300));
		this.renderEmptyState();
		this.working = append(root, $('.hydra-working', { role: 'status', 'aria-live': 'off' }));
		this.working.hidden = true;
		// Approvals and questions, a subagent's too, wait in the conversation; point there while a subagent is shown.
		this.waitingNotice = this._register(new SubagentWaitingNotice(root));
		this._register(this.waitingNotice.onDidClick(() => void this.showSubagent(undefined)));

		this.changesPanel = append(root, $('.hydra-changes', { role: 'region', 'aria-label': localize('hydra.changesLabel', "Agent changes") }));
		this.renderChangesScheduler = this._register(new RunOnceScheduler(() => this.renderChanges(), 100));
		this._register(this.changes.onDidChange(() => {
			this.renderChangesScheduler.schedule();
			this.updateRestoreButtons();
		}));
		this.renderChanges();

		this.packageStrip = new PackageStatusStrip(append(root, $('.hydra-package-strip', { role: 'status', 'aria-label': localize('hydra.packageStatus', "Package status") })));
		const composer = append(root, $('.hydra-composer'));
		this.input = this._register(new PromptInput(composer, {
			placeholder: localize('hydra.placeholder', "Ask the agent"),
			ariaLabel: localize('hydra.inputLabel', "Message the agent"),
		}));
		this.copies = this._register(new CopiedCodeTracker(this.codeEditorService, this.workspace));

		const meta = append(composer, $('.hydra-meta'));
		this.projectChip = append(bar, $('button.hydra-project-chip', { type: 'button' })) as HTMLButtonElement;
		this._register(addDisposableListener(this.projectChip, EventType.CLICK, () => this.pickProject()));
		this.worktreeChip = append(bar, $('button.hydra-worktree-chip', { type: 'button' })) as HTMLButtonElement;
		this.worktreeChip.hidden = true;
		this._register(addDisposableListener(this.worktreeChip, EventType.CLICK, () => this.onWorktreeChip()));
		this.resetWorktreeChoice();
		this._register(this.hydraAgents.onDidChange(() => {
			this.syncAgents(this.hydraAgents.agents);
			this.tabs.refresh(); // the window's projects may have changed
			this.updateProjectChip();
			this.refreshRecentList();
		}));
		this.contextChip = append(meta, $('button.hydra-context-chip', { type: 'button' })) as HTMLButtonElement;
		append(meta, $('span.hydra-hint')).textContent = localize('hydra.hint', "⏎ send   ⇧⏎ new line   esc stop");
		this.modelLabel = append(bar, $('button.hydra-model', { type: 'button', title: localize('hydra.pickModel', "Choose model") })) as HTMLButtonElement;
		this.modeButton = append(bar, $('button.hydra-mode', { type: 'button' })) as HTMLButtonElement;
		this.usage = append(bar, $('span.hydra-usage', { role: 'status' }));
		this.usage.hidden = true;
		this.usageScheduler = this._register(new RunOnceScheduler(() => void this.updateUsage(), 300));
		// The meter is redrawn on every update, so listen on its container.
		this._register(addDisposableListener(this.usage, EventType.CLICK, e => {
			if ((e.target as HTMLElement).closest('.hydra-usage-context')) {
				void this.showContextMenu();
			}
		}));
		this.stopButton = append(meta, $('button.hydra-stop', { type: 'button' })) as HTMLButtonElement;
		this.stopButton.textContent = localize('hydra.stop', "Stop");
		this.stopButton.hidden = true;

		this._register(addDisposableListener(this.input.element, EventType.KEY_DOWN, e => {
			const event = new StandardKeyboardEvent(e);
			if (event.keyCode === KeyCode.Tab && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
				event.preventDefault();
				void this.commands.executeCommand(HydraCommands.cyclePermissionMode);
			} else if (event.keyCode === KeyCode.Enter && !event.shiftKey) {
				event.preventDefault();
				void this.send();
			} else if (event.keyCode === KeyCode.Escape && this.busy) {
				event.preventDefault();
				void this.stop();
			}
		}));
		this._register(addDisposableListener(this.input.element, 'paste', e => this.onPaste(e as ClipboardEvent)));
		this._register(addDisposableListener(this.contextChip, EventType.CLICK, () => {
			this.sendEditorContext = !this.sendEditorContext;
			this.updateContextChip();
		}));
		this._register(this.editorService.onDidActiveEditorChange(() => this.updateContextChip()));
		this._register(addDisposableListener(this.stopButton, EventType.CLICK, () => this.stop()));
		this._register(addDisposableListener(this.modelLabel, EventType.CLICK, () => this.commands.executeCommand(HydraCommands.selectModel)));
		this._register(addDisposableListener(this.modeButton, EventType.CLICK, () => this.commands.executeCommand(HydraCommands.selectPermissionMode)));

		this._register(this.piHost.onEvent(e => {
			if (e.event !== 'session') {
				return;
			}
			const asks = this.tabs.track(e.sessionId, e.data);
			if (e.sessionId === this.session?.sessionId) {
				this.onAgentEvent(e.data);
				if (e.data.type === 'turnEnd' || e.data.type === 'agentEnd' || e.data.type === 'compaction') {
					this.usageScheduler?.schedule();
				}
			} else if (this.tabs.get(e.sessionId)) {
				// An agent in another tab: its questions wait there, with a notification.
				if (asks) {
					this.notifyAsking(e.sessionId);
				}
			}
			// Agents this window hasn't listed yet (just opened in another window)
			// keep their questions in the host until someone opens them.
		}));
		this._register(this.piHost.onDidStart(() => {
			this.syncPermissions();
			this.syncSpendLimits();
			this.tabs.clear();
			this.closeAskNotices();
			this.subagents.setRuns([]);
			this.subagentPoll.clear();
			this.showSubagentView(undefined);
			this.updateSplit();
			if (this.session) {
				this.session = undefined;
				this.setBusy(false);
				this.appendNotice(localize('hydra.restarted', "The agent process restarted. Your next message starts a new session."));
			}
		}));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(HydraSettings.model)) {
				this.updateModelLabel();
				this.usageScheduler?.schedule();
			}
			if (e.affectsConfiguration(HydraSettings.agentScope)) {
				this.tabs.refresh();
			}
			if (e.affectsConfiguration(HydraSettings.worktree) && !this.session) {
				this.resetWorktreeChoice();
				this.updateProjectChip();
			}
			if (e.affectsConfiguration(HydraSettings.includeEditorContext)) {
				this.updateContextChip();
			}
			if (e.affectsConfiguration(HydraSettings.permissionMode) || e.affectsConfiguration(HydraSettings.allowedCommands) || e.affectsConfiguration(HydraSettings.reviewModel)) {
				this.syncPermissions();
			}
			if (e.affectsConfiguration(HydraSettings.spendLimitPerAgent) || e.affectsConfiguration(HydraSettings.spendLimitPerDay)) {
				this.syncSpendLimits();
				this.usageScheduler?.schedule(0);
			}
		}));
		this.syncPermissions();
		this.syncSpendLimits();
		this.updateModelLabel();
		this.updateContextChip();
		this.updateProjectChip();
		this.usageScheduler.schedule(0);
		this.syncAgents(this.hydraAgents.agents);
		void this.hydraAgents.refresh();
	}

	/** Whether this window has shown its remembered agent after a (re)load. */
	private restored = false;

	/**
	 * Agents run app-wide: every window shows them all as tabs. Adds agents
	 * opened elsewhere, drops ones closed elsewhere, and after a reload shows
	 * the agent this window showed before.
	 */
	/** Agents closed here that the host may still list for a moment. */
	private readonly closing = new Set<string>();

	private syncAgents(agents: readonly LiveSession[]): void {
		const ids = new Set(agents.map(a => a.sessionId));
		for (const agent of this.tabs.agents) {
			if (!ids.has(agent.sessionId)) {
				this.askNotices.get(agent.sessionId)?.close();
				this.tabs.remove(agent.sessionId);
				if (agent.sessionId === this.session?.sessionId) {
					this.leaveSession();
					this.renderEmptyState();
					this.appendNotice(localize('hydra.closedElsewhere', "\"{0}\" was closed in another window.", agent.title));
					this.updateModelLabel();
				}
			}
		}
		// A list fetched before a close finished still has the closed agent.
		for (const id of this.closing) {
			if (!ids.has(id)) {
				this.closing.delete(id);
			}
		}
		for (const live of agents) {
			if (this.closing.has(live.sessionId)) {
				continue;
			}
			const known = this.tabs.get(live.sessionId);
			if (!known) {
				const agent = this.tabs.add(live, shortTitle(live.title));
				agent.running = live.busy;
				// The ids come with its pending events when it is shown.
				for (let i = 0; i < live.waiting; i++) {
					agent.waiting.add(`pending-${i}`);
				}
			} else if (live.title && known.title === shortTitle(undefined)) {
				known.title = shortTitle(live.title);
				this.tabs.add(known.info, known.title);
			}
		}
		if (!this.restored && agents.length > 0) {
			this.restored = true;
			const remembered = this.storage.get(CURRENT_AGENT_KEY, StorageScope.WORKSPACE);
			if (remembered && ids.has(remembered) && !this.session) {
				void this.switchTo(remembered);
			}
		}
	}

	/** Start writing a new agent that works in `cwd`. */
	async newAgentIn(cwd: string): Promise<void> {
		await this.newAgent();
		this.draftCwd = cwd;
		this.updateProjectChip();
		this.transcript.querySelector('.hydra-empty')?.remove();
		this.renderEmptyState();
	}

	/**
	 * Code copied from an editor goes in as `@path:start-end` instead of the
	 * code itself: the message stays short and editable, and the code travels
	 * alongside it as context. Anything else pastes as usual.
	 */
	private onPaste(e: ClipboardEvent): void {
		const text = e.clipboardData?.getData('text/plain') ?? '';
		e.preventDefault(); // plain text only, never markup
		const ref = text ? this.copies.find(text) : undefined;
		if (ref) {
			this.pasted.set(referenceLabel(ref), ref);
			this.input.insertReference(ref);
		} else if (text) {
			this.input.insertText(text);
		}
	}

	/** Shows what the open agent has cost so far and how full its context is. */
	private async updateUsage(): Promise<void> {
		const session = this.session;
		if (!session) {
			this.usage.hidden = true;
			return;
		}
		let usage: SessionUsage;
		try {
			usage = await this.piHost.call('usage', { sessionId: session.sessionId });
		} catch {
			this.usage.hidden = true;
			return;
		}
		if (this.session?.sessionId !== session.sessionId) {
			return; // switched agents meanwhile
		}
		this.lastUsage = usage;
		this.usage.hidden = false;
		clearNode(this.usage);
		const cost = append(this.usage, $('span.hydra-usage-cost'));
		const { agent, day } = usage.limits ?? {};
		// Show the limit that is closest; warn from 80% of it.
		const agentShare = agent ? agent.spent / agent.limit : 0;
		const dayShare = day ? day.spent / day.limit : 0;
		const total = usage.cost + usage.subagentCost;
		cost.textContent = day && dayShare >= agentShare
			? localize('hydra.usageDayShort', "{0} / {1} today", formatCost(day.spent), formatLimit(day.limit))
			: agent ? `${formatCost(agent.spent)} / ${formatLimit(agent.limit)}` : formatCost(total);
		cost.classList.toggle('subscription', usage.subscription && !agent && !day);
		const share = Math.max(agentShare, dayShare);
		cost.classList.toggle('near-limit', share >= 0.8 && share < 1);
		cost.classList.toggle('over-limit', share >= 1);
		const t = usage.tokens;
		const costLine = usage.subscription
			? localize('hydra.usageCostSubscription', "{0} at list prices; your subscription covers it", formatCost(usage.cost))
			: localize('hydra.usageCost', "{0} spent by this agent so far", formatCost(total));
		cost.title = [
			costLine,
			...(usage.subagentCost > 0 ? [localize('hydra.usageSubagents', "Subagents it ran: {0} (background runs count once waited for)", formatCost(usage.subagentCost))] : []),
			...(agent ? [localize('hydra.usageAgentLimit', "Limit for this agent: {0} of {1} billed", formatCost(agent.spent), formatLimit(agent.limit))] : []),
			...(day ? [localize('hydra.usageDayLimit', "Today, all agents: {0} of {1}", formatCost(day.spent), formatLimit(day.limit))] : []),
			localize('hydra.usageTokens', "Tokens: {0} in, {1} out, {2} cache read, {3} cache write", formatTokens(t.input), formatTokens(t.output), formatTokens(t.cacheRead), formatTokens(t.cacheWrite)),
		].join('\n');
		cost.setAttribute('aria-label', costLine);
		const ctx = usage.context;
		if (ctx) {
			const context = append(this.usage, $('button.hydra-usage-context', { type: 'button' }));
			const meter = append(context, $('span.hydra-usage-meter'));
			const fill = append(meter, $('span.hydra-usage-fill'));
			const used = ctx.tokens ?? 0;
			const share = Math.min(1, used / ctx.window);
			fill.style.width = `${Math.round(share * 100)}%`;
			context.classList.toggle('full', share >= 0.8);
			append(context, $('span.hydra-usage-label')).textContent = `${ctx.tokens === null ? '?' : formatTokens(used)} / ${formatTokens(ctx.window)}`;
			context.title = [
				ctx.tokens === null
					? localize('hydra.usageContextAfterCompaction', "The context size is known again after the next reply ({0} window)", formatTokens(ctx.window))
					: localize('hydra.usageContextTitle', "Context: {0} of {1} tokens ({2}%)", used.toLocaleString(), ctx.window.toLocaleString(), percent(used, ctx.window)),
				usage.autoCompaction
					? localize('hydra.usageAutoOn', "Compacts automatically when full. Click to compact now or change this.")
					: localize('hydra.usageAutoOff', "Auto-compaction is off. Click to compact now or turn it on."),
			].join('\n');
			context.setAttribute('aria-label', context.title);
		}
	}

	/** Compact now, or turn pi's automatic compaction on or off. */
	private async showContextMenu(): Promise<void> {
		const session = this.session;
		if (!session) {
			return;
		}
		const auto = this.lastUsage?.autoCompaction ?? true;
		type Item = IQuickPickItem & { run: () => Promise<void> };
		const items: Item[] = [
			{
				label: localize('hydra.compactNow', "Compact Now..."),
				detail: localize('hydra.compactNowDetail', "Summarize the conversation so far to free up context. Stops the agent if it is working."),
				run: () => this.compact(session),
			},
			{
				label: auto ? localize('hydra.autoCompactOff', "Turn Off Auto-Compaction") : localize('hydra.autoCompactOn', "Turn On Auto-Compaction"),
				detail: auto
					? localize('hydra.autoCompactOffDetail', "Pi compacts on its own when the context is nearly full. Applies to all agents.")
					: localize('hydra.autoCompactOnDetail', "Let pi compact on its own when the context is nearly full. Applies to all agents."),
				run: async () => {
					await this.piHost.call('setAutoCompaction', { sessionId: session.sessionId, enabled: !auto });
					this.usageScheduler?.schedule(0);
				},
			},
		];
		const picked = await this.quickInput.pick(items, { placeHolder: localize('hydra.contextMenu', "Context") });
		try {
			await picked?.run();
		} catch (err) {
			this.notificationService.error(err instanceof Error ? err.message : String(err));
		}
	}

	/** Asks what the summary should keep, then compacts; the transcript notes the result from the events. */
	private async compact(session: SessionInfo): Promise<void> {
		const instructions = await this.quickInput.input({
			title: localize('hydra.compactTitle', "Compact Context"),
			prompt: localize('hydra.compactPrompt', "What should the summary keep? Optional; press Enter to compact."),
			placeHolder: localize('hydra.compactPlaceholder', "e.g. keep the API design decisions"),
		});
		if (instructions === undefined) {
			return; // cancelled
		}
		await this.piHost.call('compact', { sessionId: session.sessionId, instructions });
	}

	/** Tells the host what the agent may do without asking, and shows the mode in the composer. */
	private syncPermissions(): void {
		const info = permissionModeInfo(this.configurationService.getValue(HydraSettings.permissionMode));
		const reviewModel = parseModelSetting(this.configurationService.getValue<string>(HydraSettings.reviewModel));
		void this.piHost.call('setPermissions', { mode: info.mode, allowed: this.allowedCommands(), ...(reviewModel ? { reviewModel } : {}) }).catch(() => undefined);
		clearNode(this.modeButton);
		append(this.modeButton, $('span' + ThemeIcon.asCSSSelector(info.icon)));
		append(this.modeButton, $('span.hydra-mode-label')).textContent = info.label;
		this.modeButton.dataset.mode = info.mode;
		this.modeButton.title = localize('hydra.modeTitle', "{0}: {1} Click or press Shift+Tab to change.", info.label, info.description);
		this.modeButton.setAttribute('aria-label', localize('hydra.modeAria', "Permission mode: {0}", info.label));
	}

	/** Tells the host the spending limits; it enforces them for every window. */
	private syncSpendLimits(): void {
		const limit = (key: HydraSettings) => {
			const value = this.configurationService.getValue<unknown>(key);
			return typeof value === 'number' && value > 0 ? value : undefined;
		};
		const perAgent = limit(HydraSettings.spendLimitPerAgent);
		const perDay = limit(HydraSettings.spendLimitPerDay);
		void this.piHost.call('setSpendLimits', { ...(perAgent ? { perAgent } : {}), ...(perDay ? { perDay } : {}) }).catch(() => undefined);
	}

	/** Why the agent stopped or a message was refused, with a way on. */
	private appendSpendLimit(hit: SpendLimitHit): void {
		const spent = formatCost(hit.spent);
		const limit = formatLimit(hit.limit);
		const message = hit.background
			? hit.scope === 'agent'
				? localize('hydra.spendAgentBackground', "Stopping background subagents: this agent has spent {0}, reaching its {1} limit.", spent, limit)
				: localize('hydra.spendDayBackground', "Stopping background subagents: agents have spent {0} today, reaching the daily {1} limit.", spent, limit)
			: hit.scope === 'agent'
				? hit.stopped
					? localize('hydra.spendAgentStopped', "Stopped: this agent has spent {0}, over its {1} limit.", spent, limit)
					: localize('hydra.spendAgentBlocked', "Not sent: this agent has spent {0} of its {1} limit.", spent, limit)
				: hit.stopped
					? localize('hydra.spendDayStopped', "Stopped: agents have spent {0} today, over the daily {1} limit.", spent, limit)
					: localize('hydra.spendDayBlocked', "Not sent: agents have spent {0} today, reaching the daily {1} limit.", spent, limit);
		const row = append(this.transcript, $('.hydra-error.hydra-spend-limit', { role: 'alert' }));
		append(row, $('span')).textContent = message;
		const session = this.session;
		const step = this.configurationService.getValue<unknown>(HydraSettings.spendLimitPerAgent);
		if (hit.scope === 'agent' && session && typeof step === 'number' && step > 0) {
			const more = append(row, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
			more.textContent = localize('hydra.spendAllowMore', "Allow {0} More", formatLimit(step));
			this.transcriptStore.add(addDisposableListener(more, EventType.CLICK, async () => {
				await this.piHost.call('allowMoreSpend', { sessionId: session.sessionId });
				more.remove();
				this.usageScheduler?.schedule(0);
				this.input.focus();
			}));
		}
		const change = append(row, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
		change.textContent = localize('hydra.spendChangeLimits', "Change Limits");
		this.transcriptStore.add(addDisposableListener(change, EventType.CLICK, () => this.commands.executeCommand('workbench.action.openSettings', 'idra.agent.spendLimit')));
		this.endProse();
		this.steps = undefined;
		this.scrollToEnd(true);
	}

	private allowedCommands(): string[] {
		const value = this.configurationService.getValue<unknown>(HydraSettings.allowedCommands);
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
	}

	/**
	 * The agent wants to run a shell command, or a tool a pi package added
	 * (`command` is then its input as JSON), and the host wants the user's OK:
	 * ask in the transcript.
	 */
	private onApprovalRequest(toolCallId: string, toolName: string, command: string, reason: string | undefined, subagent: boolean): void {
		const session = this.session;
		if (!session) {
			return;
		}
		this.setStepState(toolCallId, localize('hydra.waiting', "waiting"));
		this.endProse();
		this.steps = undefined;
		const shell = isShellTool(toolName);
		const title = subagent
			? (shell ? localize('hydra.approvalSubagentTitle', "A subagent wants to run this command") : localize('hydra.approvalSubagentToolTitle', "A subagent wants to use {0}", toolName))
			: (shell ? localize('hydra.approvalTitle', "Run this command?") : localize('hydra.approvalToolTitle', "Use {0}?", toolName));
		const card = append(this.transcript, $('.hydra-approval', { role: 'group', 'aria-label': title }));
		card.dataset.tool = toolName;
		card.classList.toggle('subagent', subagent);
		append(card, $('.hydra-approval-title')).textContent = title;
		append(card, $('pre.hydra-approval-command')).textContent = shell ? command : command.replace(/^\{\n?|\n?\}$/g, '').replace(/^ {2}/gm, '') || command;
		if (reason) {
			append(card, $('.hydra-approval-reason')).textContent = localize('hydra.approvalReason', "Reviewer: {0}", reason);
		}
		const actions = append(card, $('.hydra-approval-actions'));
		const run = append(actions, $('button.hydra-approval-run.primary', { type: 'button' })) as HTMLButtonElement;
		run.textContent = localize('hydra.approvalRun', "Run");
		const skip = append(actions, $('button.hydra-approval-skip', { type: 'button' })) as HTMLButtonElement;
		skip.textContent = localize('hydra.approvalSkip', "Skip");
		const prefix = shell ? commandPrefix(command) : toolName;
		if (prefix) {
			const entry = shell ? prefix : `${TOOL_ENTRY}${toolName}`;
			const always = append(actions, $('button.hydra-approval-always', {
				type: 'button',
				title: shell
					? localize('hydra.approvalAlwaysTitle', "Run this, and from now on run `{0}` commands without asking. Change it in Idra Settings.", prefix)
					: localize('hydra.approvalAlwaysToolTitle', "Run this, and from now on let the agent use {0} without asking. Change it in Idra Settings.", toolName),
			})) as HTMLButtonElement;
			always.textContent = localize('hydra.approvalAlways', "Always allow {0}", prefix);
			this.transcriptStore.add(addDisposableListener(always, EventType.CLICK, async () => {
				const allowed = this.allowedCommands();
				if (!allowed.includes(entry)) {
					await this.configurationService.updateValue(HydraSettings.allowedCommands, [...allowed, entry], ConfigurationTarget.USER);
				}
				await this.answerApproval(session, toolCallId, true);
			}));
		}
		this.transcriptStore.add(addDisposableListener(run, EventType.CLICK, () => this.answerApproval(session, toolCallId, true)));
		this.transcriptStore.add(addDisposableListener(skip, EventType.CLICK, () => this.answerApproval(session, toolCallId, false)));
		this.approvals.set(toolCallId, card);
		this.updateWorking();
		this.scrollToEnd(true);
	}

	/** A pi package asks the user something: a card in the transcript, answered with `answerUi`. */
	private onUiRequest(request: UiRequest): void {
		const session = this.session;
		if (!session) {
			return;
		}
		this.endProse();
		this.steps = undefined;
		const card = new QuestionCard(this.transcript, request, (value: UiAnswer) => {
			this.questions.delete(request.requestId);
			this.updateWorking();
			this.tabs.answered(session.sessionId, request.requestId);
			void this.piHost.call('answerUi', { sessionId: session.sessionId, requestId: request.requestId, ...(value === undefined ? {} : { value }) }).catch(err => {
				this.appendError(err instanceof Error ? err.message : String(err));
			});
		}, this.transcriptStore);
		this.questions.set(request.requestId, card);
		this.updateWorking();
		this.scrollToEnd(true);
	}

	private async answerApproval(session: SessionInfo, toolCallId: string, allow: boolean): Promise<void> {
		this.tabs.answered(session.sessionId, toolCallId);
		if (allow) {
			// Allowed: the step row carries on with the tool; the card has done its job.
			this.approvals.get(toolCallId)?.remove();
			this.approvals.delete(toolCallId);
			this.updateWorking();
		} else {
			this.settleApproval(toolCallId, localize('hydra.approvalSkipped', "Skipped"));
		}
		if (allow) {
			this.setStepState(toolCallId, localize('hydra.running', "running"));
		}
		await this.piHost.call('answerApproval', { sessionId: session.sessionId, toolCallId, allow }).catch(err => {
			this.appendError(err instanceof Error ? err.message : String(err));
		});
		if (this.shownSubagent && toolCallId.startsWith(SUBAGENT_CALL_PREFIX)) {
			this.subagentScheduler.schedule();
		}
	}

	/** The card's question is answered (or moot): the buttons give way to what happened. */
	private settleApproval(toolCallId: string, outcome: string): void {
		const card = this.approvals.get(toolCallId);
		if (!card) {
			return;
		}
		this.approvals.delete(toolCallId);
		card.classList.add('settled');
		const actions = card.querySelector('.hydra-approval-actions');
		if (actions) {
			clearNode(actions as HTMLElement);
			append(actions as HTMLElement, $('span.hydra-approval-outcome')).textContent = outcome;
		}
		this.updateWorking();
	}

	/** The small status after a tool row's name ("running", "reviewing", ...). */
	private setStepState(toolCallId: string, text: string, title?: string): void {
		const state = this.stepRows.get(toolCallId)?.querySelector<HTMLElement>('.hydra-step-state');
		if (state) {
			state.textContent = text;
			if (title !== undefined) {
				state.title = title;
			}
		}
	}

	private editorContextEnabled(): boolean {
		return this.configurationService.getValue<boolean>(HydraSettings.includeEditorContext) !== false;
	}

	/** Shows which file the next message tells the agent about; click to leave it out. */
	private updateContextChip(): void {
		if (!this.contextChip) {
			return;
		}
		const model = activeCodeEditor(this.editorService)?.getModel();
		this.contextChip.hidden = !model || !this.editorContextEnabled();
		if (!model) {
			return;
		}
		const name = basename(model.uri.path);
		this.contextChip.textContent = name;
		this.contextChip.classList.toggle('off', !this.sendEditorContext);
		this.contextChip.title = this.sendEditorContext
			? localize('hydra.contextOn', "The agent sees {0}: cursor, selection and the lines on screen. Click to leave it out.", name)
			: localize('hydra.contextOff', "The agent does not see the editor. Click to include {0}.", name);
	}

	private async promptContext(text: string): Promise<PromptContext | undefined> {
		const context: PromptContext = {};
		try {
			const references = await resolveReferences(text, this.pasted, this.workspace, this.fileService, uri => this.modelService.getModel(uri) ?? undefined);
			if (references.length > 0) {
				context.references = references;
			}
		} catch {
			// The agent can still read the files itself.
		}
		if (this.sendEditorContext && this.editorContextEnabled()) {
			context.editor = currentEditorContext(this.editorService, this.workspace);
		}
		return context.references || context.editor ? context : undefined;
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		// Too narrow for a column beside the transcript: the list goes above it.
		this.split?.classList.toggle('narrow', width < NARROW_SPLIT);
	}

	/** Reads the open agent's background subagents again, and the shown one's transcript. */
	private async refreshSubagents(): Promise<void> {
		const session = this.session;
		if (!session) {
			return;
		}
		let runs;
		try {
			({ runs } = await this.piHost.call('subagentRuns', { sessionId: session.sessionId }));
		} catch {
			return; // the session closed meanwhile
		}
		if (this.session !== session) {
			return;
		}
		this.subagents.setRuns(runs);
		this.updateMainRow();
		this.updateSplit();
		if (this.subagents.anyRunning) {
			if (!this.subagentPoll.value) {
				const timer = getWindow(this.split).setInterval(() => this.subagentScheduler.schedule(), SUBAGENT_POLL_MS);
				this.subagentPoll.value = toDisposable(() => getWindow(this.split).clearInterval(timer));
			}
		} else {
			this.subagentPoll.clear();
		}
		if (this.shownSubagent) {
			await this.renderSubagent(this.shownSubagent);
		}
	}

	/** Shows a subagent's transcript in place of the conversation, or the conversation again. */
	private async showSubagent(ref: SubagentRef | undefined): Promise<void> {
		this.showSubagentView(ref);
		if (ref) {
			await this.renderSubagent(ref);
		} else {
			this.input.focus();
		}
	}

	private showSubagentView(ref: SubagentRef | undefined): void {
		if (sameSubagent(ref, this.shownSubagent) && ref !== undefined) {
			return;
		}
		this.shownSubagent = ref;
		this.subagents.setSelected(ref);
		this.transcript.hidden = !!ref;
		this.subagentView.element.hidden = !ref;
		this.updateWaitingNotice();
		if (!ref) {
			this.subagentView.clear();
			this.scrollToEnd(true);
		}
	}

	private async renderSubagent(ref: SubagentRef): Promise<void> {
		const session = this.session;
		const run = this.subagents.run(ref.runId);
		const step = run?.steps[ref.step];
		if (!session || !run || !step) {
			return;
		}
		let history: HistoryItem[] = [];
		if (step.hasTranscript) {
			try {
				({ history } = await this.piHost.call('subagentTranscript', { sessionId: session.sessionId, runId: ref.runId, step: ref.step }));
			} catch {
				return;
			}
		}
		if (this.session === session && sameSubagent(this.shownSubagent, ref)) {
			this.subagentView.render(run, step, history);
		}
	}

	private updateWaitingNotice(): void {
		if (this.waitingNotice) {
			this.waitingNotice.update(!!this.shownSubagent, this.approvals.size > 0 || this.questions.size > 0);
		}
	}

	private updateMainRow(): void {
		const agent = this.session && this.tabs.get(this.session.sessionId);
		this.subagents.setMain(agent?.title ?? '', agent?.status ?? 'idle');
	}

	private updateSplit(): void {
		this.split.classList.toggle('with-subagents', this.subagents.hasRuns);
	}

	override focus(): void {
		super.focus();
		this.input?.focus();
	}

	/** Leave the current session; the next message starts a new one. */
	async newAgent(): Promise<void> {
		this.leaveSession();
		this.tabs.setCurrent(undefined);
		this.storage.remove(CURRENT_AGENT_KEY, StorageScope.WORKSPACE);
		this.resetWorktreeChoice();
		this.renderEmptyState();
		this.updateModelLabel();
		this.updateProjectChip();
		this.input.focus();
	}

	/** The model of the open agent, if one is open. */
	get currentModel(): ModelRef | undefined {
		return this.session?.model;
	}

	/** Switch the open agent to another model. Returns false when no agent is open. */
	async setModel(model: ModelRef): Promise<boolean> {
		const session = this.session;
		if (!session) {
			return false;
		}
		try {
			const info = await this.piHost.call('setModel', { sessionId: session.sessionId, model });
			const tab = this.tabs.get(info.sessionId);
			if (tab) {
				tab.info = info;
			}
			if (this.session === session) {
				this.session = info;
				this.appendNotice(localize('hydra.switchedModel', "Switched to {0}.", model.id));
				this.updateModelLabel();
			}
		} catch (err) {
			this.appendError(err instanceof Error ? err.message : String(err));
		}
		return true;
	}

	/** The saved sessions that are open right now: this window's tabs and every window's live agents. */
	private liveSessionFiles(): Set<string> {
		const files = new Set<string>();
		for (const agent of this.tabs.agents) {
			if (agent.info.sessionFile) {
				files.add(agent.info.sessionFile);
			}
		}
		for (const agent of this.hydraAgents.agents) {
			if (agent.sessionFile) {
				files.add(agent.sessionFile);
			}
		}
		return files;
	}

	/** Pick a saved agent for this workspace and open it. */
	async showAgents(): Promise<void> {
		const { projects, sessions } = await this.savedSessions();
		const liveFiles = this.liveSessionFiles();
		const isHidden = (sessionFile: string) => this.hydraAgents.isHidden(sessionFile);
		const visible = visibleSavedSessions(sessions, isHidden, liveFiles);
		if (sessions.length === 0) {
			await this.quickInput.pick([], { placeHolder: localize('hydra.noAgents', "No saved agents for this workspace yet") });
			return;
		}
		const live = new Map(this.tabs.agents.filter(a => a.info.sessionFile).map(a => [a.info.sessionFile!, a]));
		type AgentItem = IQuickPickItem & { saved?: SavedSession; hiddenEntry?: boolean };
		const items: AgentItem[] = visible.map((saved): AgentItem => {
			const { cwd } = saved;
			const agent = live.get(saved.sessionFile);
			const when = saved.sessionFile === this.session?.sessionFile
				? localize('hydra.agentCurrent', "open now")
				: agent ? localize('hydra.agentInTab', "open in a tab") : fromNow(new Date(saved.modified), true);
			return {
				label: agentTitle(saved),
				description: projects.length > 1 ? `${basename(cwd)} · ${when}` : when,
				detail: localize('hydra.agentMessages', "{0} messages", saved.messageCount),
				buttons: isOpenSavedSession(saved, liveFiles) ? undefined : [{
					iconClass: ThemeIcon.asClassName(Codicon.eyeClosed),
					tooltip: localize('hydra.hideSaved', "Hide \"{0}\" from the agent lists", agentTitle(saved)),
				}],
				saved,
			};
		});
		items.push({
			label: localize('hydra.hiddenAgentsEntry', "Hidden agents…"),
			detail: localize('hydra.hiddenAgentsEntryHint', "Select to restore a hidden agent to the lists"),
			hiddenEntry: true,
		});
		const picked = await this.quickInput.pick(items, {
			placeHolder: localize('hydra.pickAgent', "Open an agent"),
			matchOnDetail: true,
			onDidTriggerItemButton: async ({ item, removeItem }) => {
				if (item.saved && await this.hydraAgents.hideSavedAgent(item.saved)) {
					removeItem();
				}
			},
		});
		if (!picked) {
			return;
		}
		if (picked.hiddenEntry) {
			await this.showHiddenAgents();
		} else if (picked.saved) {
			await this.openAgent(picked.saved.sessionFile);
		}
	}

	/** The saved agents of this workspace's projects, newest first. */
	private async savedSessions(project?: string): Promise<{ projects: string[]; sessions: Array<SavedSession & { cwd: string }> }> {
		const projects = project === undefined ? this.openFolders() : [project];
		const lists = await Promise.all((projects.length > 0 ? projects : [await this.cwd()]).map(async cwd =>
			(await this.listAgents(cwd).catch((): SavedSession[] => [])).map(saved => ({ ...saved, cwd }))));
		return { projects, sessions: lists.flat().sort((a, b) => b.modified.localeCompare(a.modified)) };
	}

	/** List the hidden saved agents; selecting one puts it back on the lists. Restoring never opens the agent. */
	async showHiddenAgents(project?: string): Promise<void> {
		const { projects, sessions } = await this.savedSessions(project);
		const hidden = sessions.filter(s => this.hydraAgents.isHidden(s.sessionFile));
		if (hidden.length === 0) {
			await this.quickInput.pick([], { placeHolder: localize('hydra.noHiddenAgents', "No hidden agents") });
			return;
		}
		type HiddenItem = IQuickPickItem & { sessionFile: string };
		const items: HiddenItem[] = hidden.map(({ cwd, ...saved }): HiddenItem => ({
			label: agentTitle(saved),
			description: projects.length > 1 ? basename(cwd) : undefined,
			sessionFile: saved.sessionFile,
		}));
		const picked = await this.quickInput.pick(items, { placeHolder: localize('hydra.hiddenPick', "Hidden agents — select one to show it in the lists again") });
		if (picked) {
			this.hydraAgents.restoreAgent(picked.sessionFile);
		}
	}

	/** Open a saved agent and redraw its transcript. */
	async openAgent(sessionFile: string): Promise<void> {
		if (sessionFile === this.session?.sessionFile) {
			this.input.focus();
			return;
		}
		const live = this.tabs.agents.find(a => a.info.sessionFile === sessionFile);
		if (live) {
			return this.switchTo(live.sessionId);
		}
		try {
			this.show(await this.piHost.call('openSession', { sessionFile }));
		} catch (err) {
			this.appendError(err instanceof Error ? err.message : String(err));
		}
	}

	/** Show an agent from another tab: its transcript, and the questions it still waits on. */
	async switchTo(sessionId: string): Promise<void> {
		if (sessionId === this.session?.sessionId) {
			this.input.focus();
			return;
		}
		try {
			this.show(await this.piHost.call('attachSession', { sessionId }));
		} catch (err) {
			// Gone from the host (it restarted, or the session ended).
			this.tabs.remove(sessionId);
			this.appendError(err instanceof Error ? err.message : String(err));
		}
	}

	/** Cycle through the open agents. */
	async nextAgent(step: 1 | -1): Promise<void> {
		const agents = this.tabs.listed;
		if (agents.length === 0) {
			return;
		}
		const index = agents.findIndex(a => a.sessionId === this.session?.sessionId);
		const next = agents[(index + step + agents.length) % agents.length];
		await this.switchTo(next.sessionId);
	}

	private show(opened: OpenedSession): void {
		this.leaveSession();
		this.session = opened;
		const agent = this.tabs.add(opened, this.tabs.get(opened.sessionId)?.title ?? shortTitle(opened.history.find((h): h is Extract<HistoryItem, { kind: 'user' }> => h.kind === 'user')?.text));
		this.tabs.setCurrent(opened.sessionId);
		this.storage.store(CURRENT_AGENT_KEY, opened.sessionId, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.askNotices.get(opened.sessionId)?.close();
		agent.waiting.clear(); // refilled from its pending events below
		void this.changes.load(opened.sessionId).catch(() => undefined);
		this.renderHistory(opened.history);
		void this.refreshSubagents();
		if (opened.notice) {
			this.appendNotice(opened.notice);
		}
		agent.running = !!opened.busy;
		this.setBusy(!!opened.busy);
		for (const event of opened.pending ?? []) {
			this.tabs.track(opened.sessionId, event);
			this.onAgentEvent(event);
		}
		this.updateModelLabel();
		this.updateProjectChip();
		this.input.focus();
	}

	/** Close an agent's tab and its session; a working agent is stopped first, after asking. */
	async closeAgent(sessionId: string): Promise<void> {
		const agent = this.tabs.get(sessionId);
		if (!agent) {
			return;
		}
		if (agent.running) {
			const { confirmed } = await this.dialogService.confirm({
				message: localize('hydra.closeRunning', "Stop and close \"{0}\"?", agent.title),
				detail: localize('hydra.closeRunningDetail', "The agent is still working. Its session is saved, so you can open it again later."),
				primaryButton: localize('hydra.closeRunningButton', "&&Stop and Close"),
			});
			if (!confirmed) {
				return;
			}
			await this.piHost.call('abort', { sessionId }).catch(() => undefined);
		}
		const wasCurrent = sessionId === this.session?.sessionId;
		this.closing.add(sessionId);
		this.tabs.remove(sessionId);
		this.askNotices.get(sessionId)?.close();
		await this.piHost.call('disposeSession', { sessionId }).catch(() => undefined);
		if (wasCurrent) {
			const next = this.tabs.agents.at(-1);
			if (next) {
				await this.switchTo(next.sessionId);
			} else {
				await this.newAgent();
			}
		}
	}

	/** Tells the user that an agent in another tab asks something, with a way to go there. */
	private notifyAsking(sessionId: string): void {
		const agent = this.tabs.get(sessionId);
		// Every window hears every agent; the one in front tells the user.
		if (!agent || this.askNotices.has(sessionId) || !this.hostService.hasFocus) {
			return;
		}
		const handle = this.notificationService.prompt(
			Severity.Info,
			localize('hydra.agentAsks', "Agent \"{0}\" needs your answer.", agent.title),
			[{ label: localize('hydra.agentAsksShow', "Show"), run: () => void this.switchTo(sessionId) }],
		);
		this.askNotices.set(sessionId, handle);
		const listener = handle.onDidClose(() => {
			listener.dispose();
			if (this.askNotices.get(sessionId) === handle) {
				this.askNotices.delete(sessionId);
			}
		});
	}

	private closeAskNotices(): void {
		for (const handle of [...this.askNotices.values()]) {
			handle.close();
		}
	}

	/** The agent view's badge: how many agents wait for an answer. */
	private updateBadge(): void {
		const count = this.tabs.waitingCount;
		for (const [sessionId, handle] of [...this.askNotices]) {
			if (!this.tabs.get(sessionId)?.waiting.size) {
				handle.close();
			}
		}
		this.badge.value = count > 0
			? this.activityService.showViewActivity(AgentViewPane.ID, { badge: new NumberBadge(count, n => n === 1 ? localize('hydra.badgeOne', "An agent needs your answer") : localize('hydra.badgeMany', "{0} agents need your answer", n)) })
			: undefined;
	}

	/** The projects a new agent can run in: this window's folders, then every other project Hydra knows. */
	private projects(): string[] {
		return [...this.hydraAgents.projects];
	}

	/** This window's local folders. */
	private openFolders(): string[] {
		return this.workspace.getWorkspace().folders.filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
	}

	/** With several projects, which one the next new agent runs in. */
	private updateProjectChip(): void {
		void this.updateWorktreeChip();
		const projects = this.projects();
		this.projectChip.hidden = projects.length < 2 || !!this.session;
		if (this.projectChip.hidden) {
			return;
		}
		const name = basename(this.draftCwd ?? this.defaultProject() ?? projects[0]);
		this.projectChip.textContent = name;
		this.projectChip.title = localize('hydra.projectTitle', "The new agent works in {0}. Click to choose another project.", name);
	}

	private async pickProject(): Promise<void> {
		const current = this.draftCwd ?? this.defaultProject();
		const picked = await this.quickInput.pick(this.projects().map(path => ({ label: basename(path), description: this.labelService.getUriLabel(URI.file(path), { relative: false }), path, picked: path === current })), {
			placeHolder: localize('hydra.pickProject', "Which project should the new agent work in?"),
		});
		if (picked) {
			this.draftCwd = picked.path;
			this.updateProjectChip();
			this.transcript.querySelector('.hydra-empty')?.remove();
			if (!this.session) {
				this.renderEmptyState();
			}
		}
	}

	private resetWorktreeChoice(): void {
		const setting = this.configurationService.getValue<string>(HydraSettings.worktree);
		this.worktreeChoice = setting === 'always' ? true : setting === 'ask' ? undefined : false;
	}

	private isRepo(cwd: string): Promise<boolean> {
		let repo = this.repos.get(cwd);
		if (!repo) {
			repo = this.piHost.call('gitInfo', { cwd }).then(r => r.repo, () => false);
			this.repos.set(cwd, repo);
			// A folder can become a repository (git init); look again later.
			void repo.then(() => setTimeout(() => this.repos.delete(cwd), 30_000));
		}
		return repo;
	}

	/**
	 * For a new agent in a git repository: the "Own worktree" toggle. For an
	 * agent in a worktree: its branch, which finishes the worktree when clicked.
	 */
	private async updateWorktreeChip(): Promise<void> {
		const chip = this.worktreeChip;
		const worktree = this.session?.worktree;
		chip.classList.toggle('branch', !!worktree);
		if (worktree) {
			chip.hidden = false;
			chip.textContent = branchLabel(worktree);
			chip.removeAttribute('aria-pressed');
			chip.title = localize('hydra.worktreeBranchTitle', "This agent works in its own worktree, on branch {0}. Click to merge, keep, push or discard it.", worktree.branch);
			return;
		}
		if (this.session) {
			chip.hidden = true;
			return;
		}
		const cwd = await this.cwd();
		const repo = await this.isRepo(cwd);
		if (this.session || cwd !== await this.cwd()) {
			return; // changed meanwhile; a later update shows it
		}
		chip.hidden = !repo;
		chip.textContent = this.worktreeChoice === undefined
			? localize('hydra.worktreeAskChip', "Worktree: ask")
			: this.worktreeChoice
				? localize('hydra.worktreeOnChip', "Own worktree")
				: localize('hydra.worktreeOffChip', "Checkout");
		chip.setAttribute('aria-pressed', String(!!this.worktreeChoice));
		chip.title = this.worktreeChoice === undefined
			? localize('hydra.worktreeAskTitle', "You'll be asked whether the new agent gets its own worktree when you send. Click to choose now.")
			: this.worktreeChoice
				? localize('hydra.worktreeOnTitle', "The new agent works in a separate checkout on a new branch, so it doesn't touch the files here. Click to change.")
				: localize('hydra.worktreeOffTitle', "The new agent works in this checkout. Click to give it its own worktree instead.");
	}

	private onWorktreeChip(): void {
		if (this.session?.worktree) {
			void this.finishCurrentWorktree();
		} else {
			void this.pickWorktreeMode();
		}
	}

	/** Where the new agent works, and the default for new agents. */
	private async pickWorktreeMode(): Promise<void> {
		const setting = this.configurationService.getValue<string>(HydraSettings.worktree) || 'off';
		type Item = IQuickPickItem & { run: () => unknown };
		const check = (on: boolean) => on ? ThemeIcon.asClassName(Codicon.check) : undefined;
		const items: (Item | IQuickPickSeparator)[] = [
			{ type: 'separator', label: localize('hydra.worktreeThisAgent', "This agent") },
			{
				label: localize('hydra.worktreeHere', "Work in the Checkout"), iconClass: check(this.worktreeChoice === false),
				detail: localize('hydra.worktreeHereDetail', "Edits the files of {0} directly.", basename(await this.cwd())),
				run: () => { this.worktreeChoice = false; },
			},
			{
				label: localize('hydra.worktreeOwn', "Own Worktree"), iconClass: check(this.worktreeChoice === true),
				detail: localize('hydra.worktreeOwnDetail', "A separate checkout on a new branch hydra/<name>; merge it back when it is done."),
				run: () => { this.worktreeChoice = true; },
			},
			{ type: 'separator', label: localize('hydra.worktreeDefault', "Default for new agents") },
			...(([
				['off', localize('hydra.worktreeDefaultOff', "Work in the Checkout")],
				['ask', localize('hydra.worktreeDefaultAsk', "Ask Each Time")],
				['always', localize('hydra.worktreeDefaultAlways', "Own Worktree")],
			] as const).map(([value, label]): Item => ({
				label, iconClass: check(setting === value),
				run: async () => {
					await this.configurationService.updateValue(HydraSettings.worktree, value, ConfigurationTarget.USER);
					this.resetWorktreeChoice();
				},
			}))),
		];
		const picked = await this.quickInput.pick(items, { placeHolder: localize('hydra.worktreePick', "Where should the new agent work?") });
		if (picked) {
			await picked.run();
			void this.updateWorktreeChip();
		}
	}

	/** Merge, keep, push or discard the open agent's worktree. */
	async finishCurrentWorktree(): Promise<void> {
		const worktree = this.session?.worktree;
		if (!worktree) {
			return;
		}
		await finishWorktree({
			piHost: this.piHost,
			quickInput: this.quickInput,
			dialog: this.dialogService,
			notifications: this.notificationService,
			opener: this.openerService,
			changes: this.changes,
		}, worktree, this.hydraAgents.agents);
	}

	/** Whether the new agent gets a worktree, asking when the setting says so. Undefined: cancelled. */
	private async wantsWorktree(cwd: string): Promise<boolean | undefined> {
		if (this.worktreeChoice === false || !await this.isRepo(cwd)) {
			return false;
		}
		if (this.worktreeChoice) {
			return true;
		}
		const { result } = await this.dialogService.prompt<boolean | undefined>({
			type: 'question',
			message: localize('hydra.worktreeAsk', "Give this agent its own worktree?"),
			detail: localize('hydra.worktreeAskDetail', "In its own worktree the agent works in a separate checkout of {0} on a new branch, so it doesn't edit the files here or those of other agents. You merge its work back when it is done.", basename(cwd)),
			buttons: [
				{ label: localize('hydra.worktreeAskYes', "&&Own Worktree"), run: () => true },
				{ label: localize('hydra.worktreeAskNo', "&&Work Here"), run: () => false },
			],
			cancelButton: { label: localize('hydra.worktreeAskCancel', "Cancel"), run: () => undefined },
		});
		return result;
	}

	/** The project of the file open in the editor, else the first. */
	private defaultProject(): string | undefined {
		const uri = activeCodeEditor(this.editorService)?.getModel()?.uri;
		const folder = uri && this.workspace.getWorkspaceFolder(uri);
		return folder?.uri.scheme === 'file' ? folder.uri.fsPath : this.openFolders()[0] ?? this.projects()[0];
	}

	private async listAgents(cwd: string): Promise<SavedSession[]> {
		return (await this.piHost.call('listSessions', { cwd })).sessions;
	}

	/**
	 * Clear the transcript and stop showing the session. It stays open in the
	 * host, in its tab, until the user closes that.
	 */
	private leaveSession(): void {
		this.session = undefined;
		this.setBusy(false);
		this.endProse();
		this.steps = undefined;
		this.stepRows.clear();
		this.snapshotPaths.clear();
		this.approvals.clear();
		this.questions.clear();
		this.packageStrip.clear();
		this.turn = 0;
		this.transcriptStore.clear();
		this.recentStore.clear();
		clearNode(this.transcript);
		this.subagentScheduler.cancel();
		this.subagentPoll.clear();
		this.subagents.setRuns([]);
		this.showSubagentView(undefined);
		this.updateSplit();
	}

	private renderHistory(history: HistoryItem[]): void {
		for (const item of history) {
			switch (item.kind) {
				case 'user':
					this.appendUser(item.text, ++this.turn);
					break;
				case 'assistant':
					this.appendProse(item.text);
					this.endProse();
					break;
				case 'compaction':
					this.appendCompaction(item.tokensBefore);
					break;
				case 'tool': {
					const row = this.appendStep(item.toolName, item.args);
					row.classList.toggle('error', item.isError);
					const state = row.querySelector('.hydra-step-state');
					if (state) {
						state.textContent = item.isError ? localize('hydra.failed', "failed") : '';
					}
					break;
				}
			}
		}
		this.scrollToEnd(true);
	}

	private async send(): Promise<void> {
		const text = this.input.value.trim();
		if (!text) {
			return;
		}
		let worktree: boolean | undefined = false;
		const cwd = this.session ? undefined : await this.cwd();
		if (cwd) {
			worktree = await this.wantsWorktree(cwd);
			if (worktree === undefined) {
				return; // cancelled: the message stays in the composer
			}
		}
		this.input.clear();
		if (this.shownSubagent) {
			this.showSubagentView(undefined); // the message goes to the main agent: show it there
		}
		this.transcript.querySelector('.hydra-empty')?.remove();
		const turn = ++this.turn;
		this.appendUser(text, turn);
		const context = await this.promptContext(text);
		this.pasted.clear();

		try {
			if (!this.session) {
				this.session = await this.piHost.call('createSession', {
					cwd: cwd ?? await this.cwd(),
					worktree: worktree ? { name: worktreeName(text) } : undefined,
					model: this.configuredModel(),
					persist: this.configurationService.getValue<boolean>(HydraSettings.persistSessions) !== false,
				});
				if (this.session.notice) {
					this.appendNotice(this.session.notice);
				}
				this.tabs.add(this.session, shortTitle(text));
				this.tabs.setCurrent(this.session.sessionId);
				this.storage.store(CURRENT_AGENT_KEY, this.session.sessionId, StorageScope.WORKSPACE, StorageTarget.MACHINE);
				this.draftCwd = undefined;
				this.resetWorktreeChoice();
				this.updateModelLabel();
				this.updateProjectChip();
			}
			const { accepted, blocked } = await this.piHost.call('prompt', { sessionId: this.session.sessionId, text, context, whileBusy: 'steer' });
			if (blocked === 'spendLimit') {
				// The spendLimit event says why; the message goes back to the composer.
				this.transcript.querySelector(`.hydra-user[data-turn="${turn}"]`)?.remove();
				if (!this.input.value.trim()) {
					this.input.insertText(text);
				}
			} else if (!accepted) {
				this.appendError(localize('hydra.rejected', "pi did not accept that message."));
			}
		} catch (err) {
			this.appendError(err instanceof Error ? err.message : String(err));
		}
	}

	private async stop(): Promise<void> {
		if (this.session) {
			await this.piHost.call('abort', { sessionId: this.session.sessionId }).catch(() => undefined);
		}
	}

	private onAgentEvent(event: HydraAgentEvent): void {
		if (this.shownSubagent && isSubagentCallEvent(event)) {
			// The shown subagent's call was reviewed, is waiting, or was answered: show it now, not at the next poll.
			this.subagentScheduler.schedule();
		}
		switch (event.type) {
			case 'agentStart':
				this.setBusy(true);
				this.endProse();
				this.steps = undefined;
				break;
			case 'agentEnd':
				for (const [toolCallId, card] of [...this.approvals]) {
					// A background subagent can still be waiting on its card after the turn ends.
					if (!card.classList.contains('subagent')) {
						this.settleApproval(toolCallId, localize('hydra.approvalSkipped', "Skipped"));
					}
				}
				this.endProse();
				this.setBusy(false);
				break;
			case 'userMessage':
				// Typed in the terminal view (pi's TUI) on this agent's session.
				this.transcript.querySelector('.hydra-empty')?.remove();
				this.appendUser(event.text, ++this.turn);
				break;
			case 'approvalRequest':
				this.onApprovalRequest(event.toolCallId, event.toolName, event.command, event.reason, event.subagent === true);
				break;
			case 'approvalDismiss':
				this.settleApproval(event.toolCallId, localize('hydra.question.dismissed', "No longer needed"));
				break;
			case 'subagentToolEnd':
				// A subagent's call has no step row; its card, if any, and its changes settle here.
				this.settleApproval(event.toolCallId, localize('hydra.approvalSkipped', "Skipped"));
				for (const changed of this.snapshotPaths.get(event.toolCallId) ?? []) {
					void this.changes.refresh(changed);
				}
				this.snapshotPaths.delete(event.toolCallId);
				break;
			case 'uiRequest':
				this.onUiRequest(event);
				break;
			case 'uiDismiss':
				this.questions.get(event.requestId)?.settle(localize('hydra.question.dismissed', "No longer needed"));
				this.questions.delete(event.requestId);
				this.updateWorking();
				break;
			case 'uiNotify':
				this.notificationService.notify({
					severity: event.level === 'error' ? Severity.Error : event.level === 'warning' ? Severity.Warning : Severity.Info,
					message: stripAnsi(event.message),
					source: localize('hydra.packageSource', "Idra agent package"),
				});
				break;
			case 'uiStatus':
				this.packageStrip.setStatus(event.key, event.text);
				break;
			case 'uiWidget':
				if (SUBAGENT_WIDGETS.has(event.key)) {
					// pi-subagents' machine-readable status for RPC hosts: the sidebar shows it instead.
					this.subagentScheduler.schedule();
				} else {
					this.packageStrip.setWidget(event.key, event.lines);
				}
				break;
			case 'uiEditorText':
				this.input.clear();
				this.input.insertText(event.text);
				this.input.focus();
				break;
			case 'commandReview':
				if (event.state === 'reviewing') {
					this.setStepState(event.toolCallId, localize('hydra.reviewing', "reviewing"));
				} else {
					this.setStepState(event.toolCallId, localize('hydra.autoAllowed', "auto-allowed"), event.reason);
					this.stepRows.get(event.toolCallId)?.classList.add('auto-allowed');
				}
				break;
			case 'textDelta':
				this.appendProse(event.delta);
				break;
			case 'toolStart': {
				if (event.toolName === SUBAGENT_TOOL) {
					this.subagentScheduler.schedule();
				}
				const row = this.appendStep(event.toolName, event.args);
				this.stepRows.set(event.toolCallId, row);
				this.updateWorking();
				this.scrollToEnd();
				break;
			}
			case 'fileSnapshot':
				if (!event.tooLarge && this.session) {
					const uri = URI.file(event.path);
					const paths = this.snapshotPaths.get(event.toolCallId) ?? [];
					paths.push(uri);
					this.snapshotPaths.set(event.toolCallId, paths);
					this.changes.record(this.session.sessionId, this.turn, uri, event.before);
				}
				break;
			case 'toolEnd': {
				if (event.toolName === SUBAGENT_TOOL) {
					this.subagentScheduler.schedule();
				}
				this.settleApproval(event.toolCallId, localize('hydra.approvalSkipped', "Skipped"));
				for (const changed of this.snapshotPaths.get(event.toolCallId) ?? []) {
					void this.changes.refresh(changed);
				}
				this.snapshotPaths.delete(event.toolCallId);
				const row = this.stepRows.get(event.toolCallId);
				this.stepRows.delete(event.toolCallId);
				this.updateWorking();
				if (row) {
					const state = row.querySelector('.hydra-step-state');
					if (state) {
						state.textContent = event.isError
							? localize('hydra.failed', "failed")
							: row.classList.contains('auto-allowed') ? localize('hydra.autoAllowed', "auto-allowed") : '';
					}
					row.classList.toggle('error', event.isError);
					row.title = event.text.slice(0, 2000);
				}
				break;
			}
			case 'spendLimit':
				if (!event.background) {
					this.spendStopped = event.stopped;
				}
				this.appendSpendLimit(event);
				this.usageScheduler?.schedule(0);
				break;
			case 'assistantEnd':
				if (event.stopReason === 'aborted' && this.spendStopped) {
					this.spendStopped = false; // the limit notice already says so
				} else if (event.stopReason === 'aborted') {
					this.appendNotice(localize('hydra.stopped', "Stopped."));
				} else if (event.errorMessage) {
					this.appendError(event.errorMessage);
				}
				break;
			case 'retry':
				this.appendNotice(localize('hydra.retry', "Retrying ({0} of {1}): {2}", event.attempt, event.maxAttempts, event.errorMessage));
				break;
			case 'compaction':
				if (event.phase === 'start') {
					this.compactingNotice = this.appendNotice(event.reason === 'manual'
						? localize('hydra.compacting', "Compacting context…")
						: localize('hydra.compactingAuto', "The context is nearly full. Compacting…"));
					break;
				}
				// The result replaces the progress line.
				this.compactingNotice?.remove();
				this.compactingNotice = undefined;
				if (event.error) {
					this.appendError(localize('hydra.compactFailed', "Compaction failed: {0}", event.error.replace(/^Compaction failed:\s*/i, '')));
				} else if (event.aborted) {
					this.appendNotice(localize('hydra.compactStopped', "Compaction stopped."));
				} else if (event.tokensBefore !== undefined) {
					this.appendCompaction(event.tokensBefore, event.tokensAfter);
				}
				break;
		}
	}

	private renderEmptyState(): void {
		const empty = append(this.transcript, $('.hydra-empty'));
		append(empty, $('h2.hydra-empty-title')).textContent = localize('hydra.emptyTitle', "New agent");
		append(empty, $('p')).textContent = localize('hydra.emptyBody', "Runs pi in this workspace with your own keys. Sessions are saved where pi keeps them, so you can pick them up later with pi --resume.");
		// Ask the host: keys from Hydra, pi logins and environment variables all count.
		if (this.piHost.getProvidersWithKeys().length === 0) {
			void this.piHost.call('listModels', { onlyWithKeys: true }).then(({ models }) => {
				if (models.length === 0 && empty.isConnected) {
					const link = append(empty, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
					link.textContent = localize('hydra.addKey', "Sign in or add a key");
					this.transcriptStore.add(addDisposableListener(link, EventType.CLICK, () => this.commands.executeCommand(HydraCommands.openPiSettings)));
				}
			}, () => { /* host not up yet; the composer reports it on send */ });
		}
		void this.renderRecentAgents(empty);
	}

	/** Up to five saved agents under the empty state, so earlier work is one click away. Hidden ones are dropped before the cut, so older work resurfaces. */
	private async renderRecentAgents(empty: HTMLElement): Promise<void> {
		const token = ++this.recentRender;
		const cwd = await this.cwd();
		const sessions = await this.listAgents(cwd).catch((): SavedSession[] => []);
		if (sessions.length === 0 || !empty.isConnected || token !== this.recentRender || empty.querySelector('.hydra-recent')) {
			return;
		}
		const liveFiles = this.liveSessionFiles();
		const visible = visibleSavedSessions(sessions, f => this.hydraAgents.isHidden(f), liveFiles);
		const section = append(empty, $('.hydra-recent'));
		append(section, $('h3.hydra-recent-title')).textContent = localize('hydra.recent', "Recent agents");
		const list = append(section, $('ul.hydra-recent-list'));
		for (const saved of visible.slice(0, 5)) {
			const row = append(list, $('li'));
			const button = append(row, $('button.hydra-recent-item', { type: 'button' })) as HTMLButtonElement;
			append(button, $('span.hydra-recent-name')).textContent = agentTitle(saved);
			append(button, $('span.hydra-recent-when')).textContent = fromNow(new Date(saved.modified), true);
			this.recentStore.add(addDisposableListener(button, EventType.CLICK, () => this.openAgent(saved.sessionFile)));
			// An open agent keeps its place; hiding is for finished work.
			if (!isOpenSavedSession(saved, liveFiles)) {
				const hide = append(row, $('button.hydra-recent-hide' + ThemeIcon.asCSSSelector(Codicon.eyeClosed), {
					type: 'button',
					title: localize('hydra.hideSaved', "Hide \"{0}\" from the agent lists", agentTitle(saved)),
					'aria-label': localize('hydra.hideSaved', "Hide \"{0}\" from the agent lists", agentTitle(saved)),
				})) as HTMLButtonElement;
				this.recentStore.add(addDisposableListener(hide, EventType.CLICK, () => void this.hydraAgents.hideSavedAgent(saved)));
			}
		}
		if (visible.length > 5) {
			const more = append(section, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
			more.textContent = localize('hydra.allAgents', "All {0} agents", visible.length);
			this.recentStore.add(addDisposableListener(more, EventType.CLICK, () => this.showAgents()));
		}
		if (visible.length < sessions.length) {
			const hidden = append(section, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
			hidden.textContent = localize('hydra.hiddenAgents', "Hidden agents ({0})", sessions.length - visible.length);
			this.recentStore.add(addDisposableListener(hidden, EventType.CLICK, () => this.showHiddenAgents(cwd)));
		}
	}

	/** The saved-agent lists changed here or in another window: redraw the recent section when it is on screen. */
	private refreshRecentList(): void {
		const empty = this.transcript.querySelector<HTMLElement>('.hydra-empty');
		if (empty) {
			this.recentStore.clear();
			empty.querySelector('.hydra-recent')?.remove();
			void this.renderRecentAgents(empty);
		}
	}

	private appendProse(text: string): void {
		if (!this.prose) {
			const el = append(this.transcript, $('.hydra-prose'));
			this.prose = this.transcriptStore.add(this.instantiationService.createInstance(StreamingMarkdown, el, () => this.scrollToEnd(), {
				onLink: href => void this.openLink(href),
				transformLink: href => {
					const cwd = this.linkCwd();
					return cwd ? fileLinkTarget(href, cwd) : href;
				},
				afterRender: element => {
					const cwd = this.linkCwd();
					if (cwd) {
						this.fileLinks.linkify(element, cwd);
					}
				},
			}));
			this.steps = undefined;
		}
		this.prose.append(text);
	}

	private appendStep(toolName: string, args: unknown): HTMLElement {
		this.endProse();
		if (!this.steps) {
			this.steps = append(this.transcript, $('ol.hydra-steps'));
		}
		const row = append(this.steps, $('li.hydra-step'));
		append(row, $('span.hydra-step-verb')).textContent = toolName;
		const target = append(row, $('span.hydra-step-target'));
		target.textContent = describeArgs(args);
		const path = pathArg(args);
		const cwd = this.linkCwd();
		if (path && cwd) {
			this.fileLinks.linkifyPath(target, path, cwd);
		}
		append(row, $('span.hydra-step-state')).textContent = localize('hydra.running', "running");
		return row;
	}

	private appendUser(text: string, turn: number): void {
		const message = append(this.transcript, $('.hydra-user', { 'data-turn': String(turn) }));
		renderWithPills(append(message, $('.hydra-user-text')), text);
		const restore = append(message, $('button.hydra-restore.codicon.codicon-discard', {
			type: 'button',
			title: localize('hydra.restore', "Restore files to before this message"),
			'aria-label': localize('hydra.restore', "Restore files to before this message"),
		})) as HTMLButtonElement;
		restore.hidden = !this.session || !this.changes.hasCheckpoint(this.session.sessionId, turn);
		this.transcriptStore.add(addDisposableListener(restore, EventType.CLICK, () => this.restoreCheckpoint(turn)));
		this.endProse();
		this.steps = undefined;
		this.scrollToEnd(true);
	}

	/** A divider where earlier messages were summarized; the model sees only the summary above it. */
	private appendCompaction(tokensBefore: number, tokensAfter?: number): void {
		this.endProse();
		const row = append(this.transcript, $('.hydra-compaction', { role: 'separator' }));
		row.textContent = tokensAfter !== undefined
			? localize('hydra.compactedTo', "Compacted {0} tokens to about {1}", formatTokens(tokensBefore), formatTokens(tokensAfter))
			: localize('hydra.compacted', "Compacted {0} tokens of earlier conversation", formatTokens(tokensBefore));
		row.title = localize('hydra.compactedTitle', "The agent sees a summary of what came before this line.");
	}

	private appendNotice(text: string): HTMLElement {
		const notice = append(this.transcript, $('p.hydra-notice'));
		notice.textContent = text;
		this.endProse();
		this.steps = undefined;
		this.scrollToEnd();
		return notice;
	}

	private appendError(message: string): void {
		const row = append(this.transcript, $('.hydra-error', { role: 'alert' }));
		append(row, $('span')).textContent = message;
		if (/api key|no model|unauthori[sz]ed|401/i.test(message)) {
			const link = append(row, $('button.hydra-link', { type: 'button' })) as HTMLButtonElement;
			link.textContent = localize('hydra.setKey', "Sign in or add a key");
			this.transcriptStore.add(addDisposableListener(link, EventType.CLICK, () => this.commands.executeCommand(HydraCommands.openPiSettings)));
		}
		this.endProse();
		this.steps = undefined;
		this.scrollToEnd(true);
	}

	/** The current prose block is complete: render its final text, start a new block next time. */
	private endProse(): void {
		this.prose?.flush();
		this.prose = undefined;
	}

	private setBusy(busy: boolean): void {
		const started = busy && !this.busy;
		this.busy = busy;
		this.stopButton.hidden = !busy;
		if (started) {
			this.busySince = Date.now();
			const timer = setInterval(() => this.updateWorking(), 1000);
			this.workingTimer.value = { dispose: () => clearInterval(timer) };
			const runner = this.getProgressIndicator()?.show(true, 300);
			this.workingProgress.value = { dispose: () => runner?.done() };
		} else if (!busy) {
			this.workingTimer.clear();
			this.workingProgress.clear();
		}
		this.updateWorking();
	}

	/** What the agent is doing right now, and for how long, while it runs. */
	private updateWorking(): void {
		this.updateWaitingNotice();
		if (!this.working) {
			return;
		}
		this.working.hidden = !this.busy;
		if (!this.busy) {
			return;
		}
		const waiting = this.approvals.size > 0 || this.questions.size > 0;
		const tools = [...this.stepRows.values()].map(row => row.querySelector('.hydra-step-verb')?.textContent ?? '').filter(Boolean);
		const what = waiting ? localize('hydra.working.waiting', "Waiting for you")
			: tools.length > 0 ? localize('hydra.working.tool', "Running {0}", [...new Set(tools)].join(', '))
				: localize('hydra.working.thinking', "Working");
		const seconds = Math.floor((Date.now() - this.busySince) / 1000);
		const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
		this.working.classList.toggle('waiting', waiting);
		clearNode(this.working);
		append(this.working, $('span.hydra-working-dot'));
		append(this.working, $('span.hydra-working-what')).textContent = what;
		append(this.working, $('span.hydra-working-time')).textContent = elapsed;
	}

	/** Shows the restore button on messages after which the agent changed files. */
	private updateRestoreButtons(): void {
		const session = this.session;
		for (const button of this.transcript.querySelectorAll<HTMLButtonElement>('.hydra-user > .hydra-restore')) {
			const turn = Number((button.parentElement as HTMLElement).dataset.turn);
			button.hidden = !session || !this.changes.hasCheckpoint(session.sessionId, turn);
		}
	}

	/** Put the files the agent changed back as they were before message `turn`. */
	private async restoreCheckpoint(turn: number): Promise<void> {
		const session = this.session;
		if (!session) {
			return;
		}
		if (this.busy) {
			this.appendNotice(localize('hydra.restoreBusy', "Stop the agent before restoring files."));
			return;
		}
		const { confirmed } = await this.dialogService.confirm({
			message: localize('hydra.restoreConfirm', "Restore files to before this message?"),
			detail: localize('hydra.restoreDetail', "Every file the agent changed since then, with its tools or with shell commands, goes back to how it was. The conversation stays as it is."),
			primaryButton: localize({ key: 'hydra.restoreButton', comment: ['&& denotes a mnemonic'] }, "&&Restore"),
		});
		if (!confirmed || this.session !== session) {
			return;
		}
		try {
			const count = await this.changes.restore(session.sessionId, turn);
			this.appendNotice(count === 1
				? localize('hydra.restoredOne', "Restored 1 file to before message {0}.", turn)
				: localize('hydra.restoredMany', "Restored {0} files to before message {1}.", count, turn));
		} catch (err) {
			this.appendError(err instanceof Error ? err.message : String(err));
		}
	}

	/** The files with agent changes waiting for review, above the composer. */
	private async renderChanges(): Promise<void> {
		const files = this.changes.files;
		const stats = await Promise.all(files.map(uri => this.changes.stats(uri).catch(() => ({ added: 0, removed: 0 }))));
		this.changesStore.clear();
		clearNode(this.changesPanel);
		this.changesPanel.hidden = files.length === 0;
		if (files.length === 0) {
			return;
		}
		const header = append(this.changesPanel, $('.hydra-changes-header'));
		const toggle = append(header, $('button.hydra-changes-toggle', { type: 'button', 'aria-expanded': String(!this.changesCollapsed) })) as HTMLButtonElement;
		append(toggle, $(`span.codicon.codicon-chevron-${this.changesCollapsed ? 'right' : 'down'}`));
		append(toggle, $('span')).textContent = files.length === 1
			? localize('hydra.oneFileChanged', "1 file changed")
			: localize('hydra.filesChanged', "{0} files changed", files.length);
		const total = stats.reduce((a, s) => ({ added: a.added + s.added, removed: a.removed + s.removed }), { added: 0, removed: 0 });
		appendStats(toggle, total);
		this.changesStore.add(addDisposableListener(toggle, EventType.CLICK, () => {
			this.changesCollapsed = !this.changesCollapsed;
			this.renderChangesScheduler.schedule(0);
		}));
		const undoAll = append(header, $('button.hydra-changes-action', { type: 'button' })) as HTMLButtonElement;
		undoAll.textContent = localize('hydra.undoAll', "Undo all");
		undoAll.title = localize('hydra.undoAllTitle', "Put every file back as it was before the agent changed it");
		this.changesStore.add(addDisposableListener(undoAll, EventType.CLICK, () => this.changes.undoAll().catch(err => this.appendError(String(err)))));
		const keepAll = append(header, $('button.hydra-changes-action.primary', { type: 'button' })) as HTMLButtonElement;
		keepAll.textContent = localize('hydra.keepAll', "Keep all");
		keepAll.title = localize('hydra.keepAllTitle', "Accept every change the agent made");
		this.changesStore.add(addDisposableListener(keepAll, EventType.CLICK, () => this.changes.keepAll()));
		if (this.changesCollapsed) {
			return;
		}
		const list = append(this.changesPanel, $('ul.hydra-changes-list'));
		files.forEach((uri, i) => {
			const row = append(list, $('li.hydra-change'));
			const open = append(row, $('button.hydra-change-open', { type: 'button', title: this.labelService.getUriLabel(uri, { relative: true }) })) as HTMLButtonElement;
			append(open, $('span.hydra-change-name')).textContent = basename(uri.path);
			const dir = dirname(this.labelService.getUriLabel(uri, { relative: true }));
			if (dir && dir !== '.') {
				append(open, $('span.hydra-change-dir')).textContent = dir;
			}
			appendStats(open, stats[i]);
			this.changesStore.add(addDisposableListener(open, EventType.CLICK, () => this.editorService.openEditor({ resource: uri })));
			const undo = append(row, $('button.hydra-change-button.codicon.codicon-discard', { type: 'button', title: localize('hydra.undoFile', "Undo changes to this file"), 'aria-label': localize('hydra.undoFile', "Undo changes to this file") })) as HTMLButtonElement;
			this.changesStore.add(addDisposableListener(undo, EventType.CLICK, () => this.changes.undo(uri).catch(err => this.appendError(String(err)))));
			const keep = append(row, $('button.hydra-change-button.codicon.codicon-check', { type: 'button', title: localize('hydra.keepFile', "Keep changes to this file"), 'aria-label': localize('hydra.keepFile', "Keep changes to this file") })) as HTMLButtonElement;
			this.changesStore.add(addDisposableListener(keep, EventType.CLICK, () => this.changes.keep(uri)));
		});
	}

	private scrollToEnd(force = false): void {
		const t = this.transcript;
		const nearBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 80;
		if (force || nearBottom) {
			t.scrollTop = t.scrollHeight;
		}
	}

	private updateModelLabel(): void {
		const model = this.session?.model ?? this.configuredModel();
		if (!model) {
			this.modelLabel.textContent = localize('hydra.defaultModel', "pi default model");
			this.modelLabel.title = '';
			return;
		}
		const provider = this.providerNames.get(model.provider) ?? model.provider;
		this.modelLabel.textContent = `${provider} · ${model.id}`;
		this.modelLabel.title = `${model.provider}/${model.id}`;
		if (!this.providerNames.has(model.provider)) {
			void this.loadProviderNames();
		}
	}

	private loadingNames: Promise<void> | undefined;
	private loadProviderNames(): Promise<void> {
		this.loadingNames ??= this.piHost.call('listProviders').then(({ providers }) => {
			for (const p of providers) {
				this.providerNames.set(p.provider, p.name);
			}
			this.updateModelLabel();
		}, () => { /* keep provider ids */ }).finally(() => this.loadingNames = undefined);
		return this.loadingNames;
	}

	private configuredModel(): ModelRef | undefined {
		return parseModelSetting(this.configurationService.getValue<string>(HydraSettings.model));
	}

	/** The folder paths in the transcript are relative to. */
	private linkCwd(): string | undefined {
		return this.session?.cwd ?? this.draftCwd ?? this.defaultProject();
	}

	/** A click or Enter on a file the transcript mentions: open it beside the agent, or full with Cmd/Ctrl. */
	private onFileLink(e: MouseEvent | KeyboardEvent): void {
		const link = (e.target as HTMLElement | null)?.closest?.<HTMLElement>(`.${FILE_LINK_CLASS}`);
		const ref = link && fileRefOf(link);
		if (!ref) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		void openFileRef(this.editorService, this.workbenchLayout, ref, wantsFullEditor(e));
	}

	/** A markdown link in the agent's answer: web links go to the browser, paths open in the editor. */
	private async openLink(href: string): Promise<void> {
		if (/^(https?|mailto):/i.test(href)) {
			await this.openerService.open(URI.parse(href), { openExternal: true });
			return;
		}
		const cwd = this.linkCwd();
		let text = href;
		try {
			text = decodeURIComponent(href);
		} catch {
			// keep it as written
		}
		const ref = cwd ? parseFileRef(text, cwd) : undefined;
		if (ref && await this.fileLinks.isFile(ref.uri)) {
			await openFileRef(this.editorService, this.workbenchLayout, ref, false);
		} else if (/^file:/i.test(href)) {
			await this.openerService.open(URI.parse(href));
		}
	}

	private async cwd(): Promise<string> {
		const project = this.draftCwd ?? this.defaultProject();
		if (project) {
			return project;
		}
		return (await this.pathService.userHome({ preferLocal: true })).fsPath;
	}
}

/** A branch name from the first words of the first message, e.g. "fix-the-login-form". */
function worktreeName(text: string): string | undefined {
	const words = text.toLowerCase().replace(/@\S+/g, ' ').match(/[a-z0-9]+/g)?.slice(0, 4);
	return words?.length ? words.join('-') : undefined;
}

/** pi's /name for the session, else its first message on one line. */
function agentTitle(saved: SavedSession): string {
	const title = (saved.name || saved.firstMessage).replace(/\s+/g, ' ').trim();
	return title.length > 80 ? title.slice(0, 79) + '…' : title || localize('hydra.untitledAgent', "Untitled agent");
}

function appendStats(container: HTMLElement, stats: { added: number; removed: number }): void {
	const el = append(container, $('span.hydra-change-stats'));
	append(el, $('span.added')).textContent = `+${stats.added}`;
	append(el, $('span.removed')).textContent = `−${stats.removed}`;
}

/** The file a tool works on, when its arguments name one. */

