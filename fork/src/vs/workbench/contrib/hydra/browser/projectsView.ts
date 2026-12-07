/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/projectsView.css';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { fromNow } from '../../../../base/common/date.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, dirname } from '../../../../base/common/path.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IPiHostService, LiveSession, ProjectSpend, SavedSession, WorktreeInfo } from '../../../../platform/hydra/common/piHost.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkspaceEditingService } from '../../../services/workspaces/common/workspaceEditing.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { AgentViewPane } from './agentView.js';
import { shortTitle } from './agentTabs.js';
import { IHydraAgents, isOpenSavedSession } from './hydraAgents.js';
import { HydraSettings } from './hydra.js';
import { branchLabel, finishWorktree, projectOf } from './worktrees.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IHydraAgentChanges } from './agentChanges.js';
import { formatCost } from './usageFormat.js';

const COLLAPSED_KEY = 'hydra.projects.collapsed';
const RECENT_PER_PROJECT = 3;

/**
 * Every project Hydra knows, from any folder, with the agents working in
 * each. Click a project to open it here (or show it in the Explorer when it
 * already is); click an agent to open its chat. Agents run app-wide, so
 * switching projects doesn't stop them.
 */
export class ProjectsViewPane extends ViewPane {

	static readonly ID = 'hydra.projectsView';

	private list!: HTMLElement;
	private readonly listStore = this._register(new DisposableStore());
	private collapsed: Set<string>;
	/** Saved sessions per project, fetched once per refresh. */
	private readonly recent = new Map<string, Promise<SavedSession[]>>();
	/** What each project's agents spent; read again at most every few seconds, as agents change often. */
	private spend: { at: number; projects: Promise<Map<string, ProjectSpend>> } | undefined;
	private readonly renderScheduler = this._register(new RunOnceScheduler(() => this.renderList(), 50));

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
		@IHydraAgents private readonly hydraAgents: IHydraAgents,
		@IPiHostService private readonly piHost: IPiHostService,
		@IViewsService private readonly viewsService: IViewsService,
		@IHostService private readonly hostService: IHostService,
		@ICommandService private readonly commands: ICommandService,
		@ILabelService private readonly labelService: ILabelService,
		@IStorageService private readonly storage: IStorageService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IFileDialogService private readonly fileDialog: IFileDialogService,
		@IWorkspaceEditingService private readonly workspaceEditing: IWorkspaceEditingService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
		@IHydraAgentChanges private readonly changes: IHydraAgentChanges,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.collapsed = new Set(this.loadCollapsed());
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.list = append(container, $('.hydra-projects', { role: 'tree', 'aria-label': localize('hydra.projectsLabel', "Projects and their agents") }));
		this._register(this.hydraAgents.onDidChange(() => {
			this.recent.clear();
			this.renderScheduler.schedule();
		}));
		this.renderList();
	}

	/** Pick a folder, or one pi has sessions for, and put it on the list. */
	async addProject(): Promise<void> {
		const known = new Set(this.hydraAgents.projects);
		const saved = await this.piHost.call('listProjects').then(r => r.projects, () => []);
		type Item = IQuickPickItem & { path?: string };
		const browse: Item = { label: localize('hydra.browseFolder', "Browse…"), iconClass: ThemeIcon.asClassName(Codicon.folderOpened) };
		const items: (Item | IQuickPickSeparator)[] = [browse];
		const suggestions = saved.filter(p => !known.has(p.cwd));
		if (suggestions.length > 0) {
			items.push({ type: 'separator', label: localize('hydra.piProjects', "Folders with pi sessions") });
			for (const p of suggestions) {
				items.push({
					label: basename(p.cwd) || p.cwd,
					description: this.labelService.getUriLabel(URI.file(p.cwd), { relative: false }),
					detail: localize('hydra.projectSessions', "{0} sessions · {1}", p.sessions, fromNow(new Date(p.modified), true)),
					path: p.cwd,
				});
			}
		}
		const picked = await this.quickInput.pick(items, { placeHolder: localize('hydra.addProjectPick', "Add a project") });
		if (!picked) {
			return;
		}
		let path = picked.path;
		if (!path) {
			const uris = await this.fileDialog.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, title: localize('hydra.addProjectTitle', "Add Project") });
			path = uris?.[0]?.scheme === 'file' ? uris[0].fsPath : undefined;
		}
		if (path) {
			this.collapsed.delete(path);
			this.hydraAgents.addProject(path);
		}
	}

	refresh(): Promise<void> {
		this.recent.clear();
		this.spend = undefined;
		return this.hydraAgents.refresh();
	}

	private renderList(): void {
		this.listStore.clear();
		clearNode(this.list);
		const projects = this.hydraAgents.projects;
		if (projects.length === 0) {
			const empty = append(this.list, $('.hydra-projects-empty'));
			append(empty, $('p')).textContent = localize('hydra.noProjects', "No projects yet. Add the folders you work in, and their agents show up here.");
			const add = append(empty, $('button.hydra-projects-add', { type: 'button' })) as HTMLButtonElement;
			add.textContent = localize('hydra.addProjectButton', "Add Project");
			this.listStore.add(addDisposableListener(add, EventType.CLICK, () => this.addProject()));
			return;
		}
		const agents = this.hydraAgents.agents;
		for (const path of projects) {
			this.renderProject(path, agents.filter(a => projectOf(a) === path));
		}
	}

	private projectSpend(): Promise<Map<string, ProjectSpend>> {
		if (!this.spend || Date.now() - this.spend.at > 10_000) {
			const projects = this.piHost.call('projectSpend').then(r => new Map(r.projects.map(p => [p.cwd, p])), () => new Map<string, ProjectSpend>());
			this.spend = { at: Date.now(), projects };
		}
		return this.spend.projects;
	}

	/** The project's spend, once known; nothing for a project that spent nothing. */
	private renderSpend(cost: HTMLElement, path: string): void {
		cost.hidden = true;
		void this.projectSpend().then(projects => {
			const spend = projects.get(path);
			if (!spend || !cost.isConnected) {
				return;
			}
			const covered = spend.listTotal - spend.total;
			const onlySubscription = spend.total < 0.005 && covered > 0;
			cost.hidden = false;
			cost.textContent = formatCost(onlySubscription ? spend.listTotal : spend.total);
			cost.classList.toggle('subscription', onlySubscription);
			cost.title = [
				localize('hydra.projectSpendTotal', "Agents here have spent {0} in all, {1} today", formatCost(spend.total), formatCost(spend.today)),
				...(covered >= 0.005 ? [localize('hydra.projectSpendCovered', "Your subscriptions covered another {0} at list prices ({1} today)", formatCost(covered), formatCost(spend.listToday - spend.today))] : []),
				localize('hydra.projectSpendNote', "At the models' list prices, subagents and worktrees included, from every saved pi session"),
			].join('\n');
		});
	}

	private renderProject(path: string, agents: readonly LiveSession[]): void {
		const open = this.hydraAgents.isOpenHere(path);
		const collapsed = this.collapsed.has(path);
		const name = basename(path) || path;
		const fullPath = this.labelService.getUriLabel(URI.file(path), { relative: false });
		const group = append(this.list, $('.hydra-project', { role: 'treeitem', 'aria-expanded': String(!collapsed), 'aria-label': name }));
		group.classList.toggle('open', open);
		group.dataset.path = path;

		const row = append(group, $('.hydra-project-row', { tabindex: '0', title: open
			? localize('hydra.projectOpenTitle', "{0}\nOpen in this window. Click to show it in the Explorer.", fullPath)
			: localize('hydra.projectTitle3', "{0}\nClick to switch this window to it. Agents keep running.", fullPath) }));
		const twistie = append(row, $('span.hydra-project-twistie' + ThemeIcon.asCSSSelector(collapsed ? Codicon.chevronRight : Codicon.chevronDown)));
		append(row, $('span.hydra-project-icon' + ThemeIcon.asCSSSelector(open ? Codicon.rootFolderOpened : Codicon.rootFolder)));
		append(row, $('span.hydra-project-name')).textContent = name;
		append(row, $('span.hydra-project-path')).textContent = this.labelService.getUriLabel(URI.file(dirname(path)), { relative: false });
		const busy = agents.filter(a => a.busy).length;
		const waiting = agents.filter(a => a.waiting > 0).length;
		if (agents.length > 0) {
			const count = append(row, $('span.hydra-project-count'));
			count.textContent = String(agents.length);
			count.classList.toggle('waiting', waiting > 0);
			count.classList.toggle('working', waiting === 0 && busy > 0);
			count.title = waiting > 0
				? localize('hydra.projectWaiting', "{0} agents, {1} waiting for you", agents.length, waiting)
				: localize('hydra.projectAgents', "{0} agents, {1} working", agents.length, busy);
		}
		this.renderSpend(append(row, $('span.hydra-project-cost')), path);
		const actions = append(row, $('.hydra-project-actions'));
		this.action(actions, Codicon.add, localize('hydra.newAgentHere', "New Agent in {0}", name), () => this.newAgentIn(path));
		this.action(actions, Codicon.emptyWindow, localize('hydra.openNewWindow', "Open in New Window"), () => this.hostService.openWindow([{ folderUri: URI.file(path) }], { forceNewWindow: true }));
		if (!open && agents.length === 0) {
			this.action(actions, Codicon.close, localize('hydra.removeProject', "Remove from List"), () => this.hydraAgents.removeProject(path));
		}

		this.listStore.add(addDisposableListener(twistie, EventType.CLICK, e => {
			e.stopPropagation();
			this.toggle(path);
		}));
		this.listStore.add(addDisposableListener(row, EventType.CLICK, () => this.openProject(path)));
		this.listStore.add(addDisposableListener(row, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				void this.openProject(path);
			} else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
				e.preventDefault();
				if ((e.key === 'ArrowLeft') !== collapsed) {
					this.toggle(path);
				}
			}
		}));

		if (collapsed) {
			return;
		}
		const children = append(group, $('ul.hydra-project-agents', { role: 'group' }));
		for (const agent of agents) {
			const status = agent.waiting > 0 ? 'waiting' : agent.busy ? 'working' : 'idle';
			const item = append(children, $('li.hydra-project-agent', { role: 'treeitem', tabindex: '0' }));
			item.dataset.status = status;
			item.dataset.session = agent.sessionId;
			append(item, $('span.hydra-agent-dot', { 'aria-hidden': 'true' }));
			append(item, $('span.hydra-project-agent-title')).textContent = shortTitle(agent.title);
			const worktree = agent.worktree;
			if (worktree) {
				const branch = append(item, $('span.hydra-project-agent-branch'));
				branch.textContent = branchLabel(worktree);
				branch.title = localize('hydra.agentBranch', "Works in its own worktree, on branch {0}", worktree.branch);
			}
			append(item, $('span.hydra-project-agent-state')).textContent = status === 'waiting'
				? localize('hydra.agentWaiting', "needs you")
				: status === 'working' ? localize('hydra.agentWorking', "working") : '';
			if (worktree) {
				const actions = append(item, $('.hydra-project-actions'));
				this.action(actions, Codicon.gitMerge, localize('hydra.finishWorktree', "Finish Worktree (merge, keep, push or discard)"), () => this.finish(worktree));
			}
			item.title = localize('hydra.openAgentChat', "Open this agent's chat");
			this.onActivate(item, () => this.showAgent(agent.sessionId));
		}
		void this.renderRecent(path, children, agents);
	}

	/** A few saved sessions under the live agents, dimmed, so earlier work in a project is one click away. */
	private async renderRecent(path: string, children: HTMLElement, agents: readonly LiveSession[]): Promise<void> {
		let sessions = this.recent.get(path);
		if (!sessions) {
			sessions = this.piHost.call('listSessions', { cwd: path }).then(r => r.sessions, (): SavedSession[] => []);
			this.recent.set(path, sessions);
		}
		const all = await sessions;
		// Live agents have their own rows and are never hidden; saved history shows what is left, minus what the user hid.
		const live = new Set<string>();
		for (const agent of agents) {
			if (agent.sessionFile) {
				live.add(agent.sessionFile);
			}
		}
		const saved = all.filter(s => !live.has(s.sessionFile) && (s.open || !this.hydraAgents.isHidden(s.sessionFile))).slice(0, RECENT_PER_PROJECT);
		if (!children.isConnected) {
			return;
		}
		for (const s of saved) {
			const item = append(children, $('li.hydra-project-agent.saved', { role: 'treeitem', tabindex: '0' }));
			append(item, $('span.hydra-project-saved-icon' + ThemeIcon.asCSSSelector(Codicon.history), { 'aria-hidden': 'true' }));
			append(item, $('span.hydra-project-agent-title')).textContent = shortTitle(s.name || s.firstMessage);
			append(item, $('span.hydra-project-agent-state')).textContent = fromNow(new Date(s.modified), true);
			item.title = localize('hydra.reopenAgent', "Reopen this saved agent");
			this.onActivate(item, () => this.openSaved(s.sessionFile));
			// An open agent keeps its place; hiding is for finished work.
			if (!isOpenSavedSession(s, live)) {
				const actions = append(item, $('.hydra-project-actions'));
				this.action(actions, Codicon.eyeClosed, localize('hydra.hideSaved', "Hide \"{0}\" from the agent lists", shortTitle(s.name || s.firstMessage)), () => this.hydraAgents.hideSavedAgent(s));
			}
		}
		const hidden = all.filter(s => !isOpenSavedSession(s, live) && this.hydraAgents.isHidden(s.sessionFile)).length;
		if (hidden > 0) {
			const row = append(children, $('li.hydra-project-none'));
			const restore = append(row, $('button.hydra-project-restore', { type: 'button' }));
			restore.textContent = localize('hydra.projectHiddenAgents', "Hidden agents ({0})", hidden);
			this.listStore.add(addDisposableListener(restore, EventType.CLICK, async () => (await this.agentView())?.showHiddenAgents(path)));
		} else if (agents.length === 0 && saved.length === 0) {
			const none = append(children, $('li.hydra-project-none'));
			none.textContent = localize('hydra.noAgentsYet', "No agents yet");
		}
	}

	private action(container: HTMLElement, icon: ThemeIcon, label: string, run: () => unknown): void {
		const button = append(container, $('button.hydra-project-action' + ThemeIcon.asCSSSelector(icon), { type: 'button', title: label, 'aria-label': label }));
		this.listStore.add(addDisposableListener(button, EventType.CLICK, e => {
			e.stopPropagation();
			void run();
		}));
	}

	private onActivate(element: HTMLElement, run: () => unknown): void {
		this.listStore.add(addDisposableListener(element, EventType.CLICK, () => void run()));
		this.listStore.add(addDisposableListener(element, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.target === element && (e.key === 'Enter' || e.key === ' ')) {
				e.preventDefault();
				void run();
			}
		}));
	}

	private toggle(path: string): void {
		if (!this.collapsed.delete(path)) {
			this.collapsed.add(path);
		}
		this.storage.store(COLLAPSED_KEY, JSON.stringify([...this.collapsed]), StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.renderList();
	}

	/**
	 * Switch this window to the project; one already open here shows in the
	 * Explorer. The window's folders are swapped in place rather than the
	 * window reopened: editors stay open and nothing reloads (the first switch
	 * turns the window into an untitled multi-root workspace, which restarts
	 * the extension host once). `idra.projects.reloadOnSwitch` reopens instead.
	 */
	private async openProject(path: string): Promise<void> {
		const uri = URI.file(path);
		if (!this.hydraAgents.isOpenHere(path)) {
			if (this.configurationService.getValue<boolean>(HydraSettings.reloadOnSwitch)) {
				await this.hostService.openWindow([{ folderUri: uri }], { forceReuseWindow: true });
				return;
			}
			const count = this.workspace.getWorkspace().folders.length;
			await this.workspaceEditing.updateFolders(0, count, [{ uri }], { force: true });
		}
		await this.commands.executeCommand('workbench.view.explorer');
		await this.commands.executeCommand('revealInExplorer', uri).catch(() => undefined);
	}

	private async agentView(): Promise<AgentViewPane | undefined> {
		return (await this.viewsService.openView<AgentViewPane>(AgentViewPane.ID, true)) ?? undefined;
	}

	private async showAgent(sessionId: string): Promise<void> {
		await (await this.agentView())?.switchTo(sessionId);
	}

	private async openSaved(sessionFile: string): Promise<void> {
		await (await this.agentView())?.openAgent(sessionFile);
	}

	private async finish(worktree: WorktreeInfo): Promise<void> {
		await finishWorktree({
			piHost: this.piHost,
			quickInput: this.quickInput,
			dialog: this.dialogService,
			notifications: this.notificationService,
			opener: this.openerService,
			changes: this.changes,
		}, worktree, this.hydraAgents.agents);
		this.recent.clear();
		void this.hydraAgents.refresh();
	}

	private async newAgentIn(path: string): Promise<void> {
		await (await this.agentView())?.newAgentIn(path);
	}

	private loadCollapsed(): string[] {
		try {
			const value = JSON.parse(this.storage.get(COLLAPSED_KEY, StorageScope.APPLICATION, '[]'));
			return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
		} catch {
			return [];
		}
	}
}
