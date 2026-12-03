/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/harnessView.css';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, join } from '../../../../base/common/path.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { HarnessInfo, HarnessItem, HarnessTool, IPiHostService } from '../../../../platform/hydra/common/piHost.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { shortTitle } from './agentTabs.js';
import { IHydraAgents } from './hydraAgents.js';

/** Scheme of the read-only documents the Harness view opens (system prompt, last request). */
export const HARNESS_SCHEME = 'hydra-harness';

type HarnessDocument = 'system-prompt.md' | 'last-request.json';

/** Session events after which the harness (or its last request) may differ. */
const HARNESS_EVENTS = new Set(['harnessChanged', 'providerRequest', 'agentStart', 'agentEnd']);

/** The read-only document `name` of the agent `sessionId`. */
export function harnessUri(sessionId: string, name: HarnessDocument): URI {
	return URI.from({ scheme: HARNESS_SCHEME, path: `/${sessionId}/${name}` });
}

/**
 * Open the focused agent's system prompt or last request. Says so when there
 * is no agent, or no request yet.
 */
export async function openHarnessDocument(agents: IHydraAgents, piHost: IPiHostService, editorService: IEditorService, notifications: INotificationService, name: HarnessDocument): Promise<void> {
	const session = agents.focused;
	if (!session) {
		notifications.info(localize('hydra.harnessNoAgent', "Open an agent first."));
		return;
	}
	if (name === 'last-request.json') {
		const { request } = await piHost.call('lastRequest', { sessionId: session.sessionId });
		if (!request) {
			notifications.info(localize('hydra.harnessNoRequest', "This agent has not sent a request to its model yet. Send it a message, then inspect the request."));
			return;
		}
	}
	await editorService.openEditor({ resource: harnessUri(session.sessionId, name), options: { pinned: true } });
}

/** Reload the focused agent's harness (settings, extensions, skills, prompts, context files), keeping its conversation. */
export async function reloadHarness(agents: IHydraAgents, piHost: IPiHostService, notifications: INotificationService): Promise<void> {
	const session = agents.focused;
	if (!session) {
		notifications.info(localize('hydra.harnessNoAgent', "Open an agent first."));
		return;
	}
	try {
		await piHost.call('reloadHarness', { sessionId: session.sessionId });
	} catch (err) {
		notifications.error(localize('hydra.harnessReloadFailed', "Could not reload the harness: {0}", (err as Error).message));
	}
}

/**
 * Serves `hydra-harness:/<sessionId>/system-prompt.md` and `last-request.json`:
 * what the agent sends its model, read-only. Open documents follow the agent.
 */
export class HarnessDocuments extends Disposable implements IWorkbenchContribution, ITextModelContentProvider {

	static readonly ID = 'workbench.contrib.hydraHarnessDocuments';

	private readonly updates = new Map<string, RunOnceScheduler>();

	constructor(
		@ITextModelService textModelService: ITextModelService,
		@IModelService private readonly modelService: IModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@IPiHostService private readonly piHost: IPiHostService,
	) {
		super();
		this._register(textModelService.registerTextModelContentProvider(HARNESS_SCHEME, this));
		this._register(this.piHost.onEvent(e => {
			if (e.event === 'session' && HARNESS_EVENTS.has(e.data.type)) {
				this.scheduleUpdate(e.sessionId);
			}
		}));
		this._register({ dispose: () => this.updates.forEach(s => s.dispose()) });
	}

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		const text = await this.contentOf(resource);
		const existing = this.modelService.getModel(resource);
		if (existing) {
			existing.setValue(text);
			return existing;
		}
		const language = resource.path.endsWith('.json') ? 'json' : 'markdown';
		return this.modelService.createModel(text, this.languageService.createById(language), resource);
	}

	private scheduleUpdate(sessionId: string): void {
		let scheduler = this.updates.get(sessionId);
		if (!scheduler) {
			scheduler = new RunOnceScheduler(() => void this.update(sessionId), 200);
			this.updates.set(sessionId, scheduler);
		}
		scheduler.schedule();
	}

	private async update(sessionId: string): Promise<void> {
		for (const name of ['system-prompt.md', 'last-request.json'] as const) {
			const uri = harnessUri(sessionId, name);
			const model = this.modelService.getModel(uri);
			if (model) {
				const text = await this.contentOf(uri);
				if (!model.isDisposed() && model.getValue() !== text) {
					model.setValue(text);
				}
			}
		}
	}

	private async contentOf(resource: URI): Promise<string> {
		const [, sessionId, name] = resource.path.split('/');
		try {
			if (name === 'last-request.json') {
				const { request } = await this.piHost.call('lastRequest', { sessionId });
				return request ? request.json : '{}\n';
			}
			const harness = await this.piHost.call('harness', { sessionId });
			return harness.systemPrompt;
		} catch (err) {
			return localize('hydra.harnessGone', "This agent is closed. ({0})", (err as Error).message);
		}
	}
}

registerWorkbenchContribution2(HarnessDocuments.ID, HarnessDocuments, WorkbenchPhase.BlockRestore);

type SectionId = 'system' | 'context' | 'tools' | 'extensions' | 'skills' | 'prompts' | 'settings' | 'problems';

/**
 * The layers that make up the focused agent: its system prompt, context
 * files, tools (each can be switched off), extensions, skills, prompt
 * templates, settings files and anything that failed to load. Each opens its
 * file. Reloading the harness picks up changes without ending the chat.
 */
export class HarnessViewPane extends ViewPane {

	static readonly ID = 'hydra.harnessView';

	private tree!: HTMLElement;
	private readonly bodyStore = this._register(new DisposableStore());
	private harness: HarnessInfo | undefined;
	private error: string | undefined;
	private readonly collapsed = new Set<SectionId>(['prompts']);
	private readonly refreshScheduler = this._register(new RunOnceScheduler(() => void this.refresh(), 150));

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
		@IEditorService private readonly editorService: IEditorService,
		@IFileService private readonly fileService: IFileService,
		@ILabelService private readonly labelService: ILabelService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.tree = append(container, $('.hydra-harness', { role: 'tree', 'aria-label': localize('hydra.harnessLabel', "Harness of the agent") }));
		this._register(this.hydraAgents.onDidChangeFocused(() => this.refreshScheduler.schedule(0)));
		this._register(this.piHost.onEvent(e => {
			if (e.event === 'session' && e.sessionId === this.hydraAgents.focused?.sessionId && HARNESS_EVENTS.has(e.data.type)) {
				this.refreshScheduler.schedule();
			}
		}));
		this._register(this.piHost.onDidStart(() => this.refreshScheduler.schedule()));
		this._register(this.onDidChangeBodyVisibility(visible => visible && this.refreshScheduler.schedule(0)));
		void this.refresh();
	}

	async refresh(): Promise<void> {
		const session = this.hydraAgents.focused;
		if (!session) {
			this.harness = undefined;
			this.error = undefined;
		} else {
			try {
				this.harness = await this.piHost.call('harness', { sessionId: session.sessionId });
				this.error = undefined;
			} catch (err) {
				this.harness = undefined;
				this.error = (err as Error).message;
			}
		}
		this.renderTree();
	}

	private renderTree(): void {
		this.bodyStore.clear();
		clearNode(this.tree);
		const h = this.harness;
		if (!h) {
			const empty = append(this.tree, $('.hydra-harness-empty'));
			empty.textContent = this.error
				? localize('hydra.harnessError', "Could not read the harness: {0}", this.error)
				: localize('hydra.harnessEmpty', "Open an agent to see its harness: the system prompt, context files, tools, extensions, skills and settings that make it behave the way it does.");
			return;
		}

		const header = append(this.tree, $('.hydra-harness-header'));
		append(header, $('span.hydra-harness-agent')).textContent = shortTitle(this.hydraAgents.agents.find(a => a.sessionId === h.sessionId)?.title ?? '') || localize('hydra.harnessAgent', "Agent");
		append(header, $('span.hydra-harness-cwd')).textContent = this.labelService.getUriLabel(URI.file(h.cwd), { relative: false });

		// System prompt
		const system = this.section('system', localize('hydra.harnessSystem', "System Prompt"), String(h.systemPromptFiles.length || ''));
		if (system) {
			this.row(system, Codicon.eye, localize('hydra.harnessViewSystemPrompt', "View Full System Prompt"), localize('hydra.harnessSystemChars', "{0} characters", h.systemPrompt.length), () => this.openDocument('system-prompt.md'));
			this.row(system, Codicon.json, localize('hydra.harnessInspect', "Inspect Last Request"), h.hasRequest ? '' : localize('hydra.harnessNoRequestYet', "none yet"), () => this.openDocument('last-request.json'), !h.hasRequest);
			for (const file of h.systemPromptFiles) {
				this.fileRow(system, file, h);
			}
		}

		// Context files
		const context = this.section('context', localize('hydra.harnessContext', "Context Files"), String(h.contextFiles.length));
		if (context) {
			for (const file of h.contextFiles) {
				this.fileRow(context, file, h);
			}
			if (h.contextFiles.length === 0) {
				this.row(context, Codicon.add, localize('hydra.harnessCreateAgentsMd', "Create AGENTS.md"), localize('hydra.harnessAgentsMdHint', "instructions for every agent here"), () => this.createAgentsMd(h));
			}
		}

		// Tools
		const activeCount = h.tools.filter(t => t.active).length;
		const tools = this.section('tools', localize('hydra.harnessTools', "Tools"), `${activeCount}/${h.tools.length}`);
		if (tools) {
			for (const tool of h.tools) {
				this.toolRow(tools, tool);
			}
		}

		this.itemSection('extensions', localize('hydra.harnessExtensions', "Extensions"), h.extensions, Codicon.extensions, h);
		this.itemSection('skills', localize('hydra.harnessSkills', "Skills"), h.skills, Codicon.lightbulb, h);
		this.itemSection('prompts', localize('hydra.harnessPrompts', "Prompt Templates"), h.prompts, Codicon.symbolSnippet, h);

		// Settings
		const settings = this.section('settings', localize('hydra.harnessSettings', "Settings"), '');
		if (settings) {
			this.settingsRow(settings, localize('hydra.harnessUserSettings', "User Settings"), h.settingsFiles.user);
			this.settingsRow(settings, localize('hydra.harnessProjectSettings', "Project Settings"), h.settingsFiles.project);
			this.settingsRow(settings, localize('hydra.harnessModels', "Models"), h.settingsFiles.models);
		}

		// Problems
		if (h.problems.length > 0) {
			const problems = this.section('problems', localize('hydra.harnessProblems', "Problems"), String(h.problems.length), true);
			if (problems) {
				for (const problem of h.problems) {
					const row = append(problems, $('li.hydra-harness-row.problem', { role: 'treeitem' }));
					append(row, $('span.hydra-harness-icon' + ThemeIcon.asCSSSelector(Codicon.warning)));
					const text = append(row, $('span.hydra-harness-name'));
					text.textContent = problem;
					row.title = problem;
				}
			}
		}
	}

	/** A collapsible section; returns its list, or undefined when collapsed. */
	private section(id: SectionId, title: string, count: string, warn = false): HTMLElement | undefined {
		const collapsed = this.collapsed.has(id);
		const section = append(this.tree, $('.hydra-harness-section', { role: 'treeitem', 'aria-expanded': String(!collapsed), 'aria-label': title }));
		section.dataset.section = id;
		const head = append(section, $('.hydra-harness-section-head', { tabindex: '0' }));
		append(head, $('span.hydra-harness-twistie' + ThemeIcon.asCSSSelector(collapsed ? Codicon.chevronRight : Codicon.chevronDown)));
		append(head, $('span.hydra-harness-section-title')).textContent = title;
		if (count) {
			const badge = append(head, $('span.hydra-harness-count'));
			badge.textContent = count;
			badge.classList.toggle('warn', warn);
		}
		const toggle = () => {
			if (!this.collapsed.delete(id)) {
				this.collapsed.add(id);
			}
			this.renderTree();
		};
		this.bodyStore.add(addDisposableListener(head, EventType.CLICK, toggle));
		this.bodyStore.add(addDisposableListener(head, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowLeft' && !collapsed) || (e.key === 'ArrowRight' && collapsed)) {
				e.preventDefault();
				toggle();
			}
		}));
		return collapsed ? undefined : append(section, $('ul.hydra-harness-list', { role: 'group' }));
	}

	private row(list: HTMLElement, icon: ThemeIcon, name: string, detail: string, run: (() => unknown) | undefined, disabled = false): HTMLElement {
		const row = append(list, $('li.hydra-harness-row', { role: 'treeitem' }));
		append(row, $('span.hydra-harness-icon' + ThemeIcon.asCSSSelector(icon)));
		append(row, $('span.hydra-harness-name')).textContent = name;
		if (detail) {
			append(row, $('span.hydra-harness-detail')).textContent = detail;
		}
		row.classList.toggle('disabled', disabled);
		if (run && !disabled) {
			row.tabIndex = 0;
			row.classList.add('action');
			this.bodyStore.add(addDisposableListener(row, EventType.CLICK, () => void run()));
			this.bodyStore.add(addDisposableListener(row, EventType.KEY_DOWN, (e: KeyboardEvent) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					void run();
				}
			}));
		}
		return row;
	}

	private fileRow(list: HTMLElement, path: string, h: HarnessInfo): void {
		const row = this.row(list, Codicon.file, basename(path), this.where(path, h), () => this.openFile(path));
		row.title = path;
	}

	private toolRow(list: HTMLElement, tool: HarnessTool): void {
		const row = append(list, $('li.hydra-harness-row.tool', { role: 'treeitem' }));
		row.classList.toggle('inactive', !tool.active);
		const box = append(row, $('input.hydra-harness-check', { type: 'checkbox' })) as HTMLInputElement;
		box.checked = tool.active;
		box.setAttribute('aria-label', localize('hydra.harnessToolToggle', "Give the agent the {0} tool", tool.name));
		this.bodyStore.add(addDisposableListener(box, EventType.CHANGE, () => void this.setTool(tool.name, box.checked)));
		const name = append(row, $('span.hydra-harness-name'));
		name.textContent = tool.name;
		append(row, $('span.hydra-harness-source')).textContent = tool.source;
		if (tool.path) {
			name.classList.add('link');
			this.bodyStore.add(addDisposableListener(name, EventType.CLICK, () => void this.openFile(tool.path!)));
		}
		row.title = [tool.description, tool.path ?? localize('hydra.harnessFrom', "From: {0}", tool.source)].filter(Boolean).join('\n');
	}

	private itemSection(id: SectionId, title: string, items: readonly HarnessItem[], icon: ThemeIcon, h: HarnessInfo): void {
		const list = this.section(id, title, String(items.length));
		if (!list) {
			return;
		}
		if (items.length === 0) {
			append(list, $('li.hydra-harness-none')).textContent = localize('hydra.harnessNone', "None");
			return;
		}
		for (const item of items) {
			const path = item.path;
			const row = this.row(list, icon, item.name, item.source, path ? () => this.openFile(path) : undefined);
			row.title = [item.description, path ? this.where(path, h) : undefined].filter(Boolean).join('\n');
		}
	}

	private settingsRow(list: HTMLElement, label: string, path: string): void {
		const row = this.row(list, Codicon.settingsGear, label, this.labelService.getUriLabel(URI.file(path), { relative: false }), () => this.openFile(path, true));
		row.title = path;
	}

	/** A short place for `path`: relative to the project, `~/.pi/agent/…`, or as is. */
	private where(path: string, h: HarnessInfo): string {
		if (path.startsWith(h.cwd + '/')) {
			return path.slice(h.cwd.length + 1);
		}
		return this.labelService.getUriLabel(URI.file(path), { relative: false });
	}

	private async setTool(name: string, on: boolean): Promise<void> {
		const h = this.harness;
		if (!h) {
			return;
		}
		const active = h.tools.filter(t => t.name === name ? on : t.active).map(t => t.name);
		try {
			this.harness = await this.piHost.call('setTools', { sessionId: h.sessionId, active });
		} catch (err) {
			this.notificationService.error(localize('hydra.harnessToolFailed', "Could not switch the tool: {0}", (err as Error).message));
		}
		this.renderTree();
	}

	private async openDocument(name: HarnessDocument): Promise<void> {
		await openHarnessDocument(this.hydraAgents, this.piHost, this.editorService, this.notificationService, name);
	}

	/** Open a harness file; settings files that don't exist yet are created empty (`{}`). */
	private async openFile(path: string, createJson = false): Promise<void> {
		const uri = URI.file(path);
		if (createJson && !(await this.fileService.exists(uri))) {
			await this.fileService.writeFile(uri, VSBuffer.fromString('{\n}\n'));
		}
		await this.editorService.openEditor({ resource: uri, options: { pinned: true } });
	}

	private async createAgentsMd(h: HarnessInfo): Promise<void> {
		const uri = URI.file(join(h.cwd, 'AGENTS.md'));
		if (!(await this.fileService.exists(uri))) {
			await this.fileService.writeFile(uri, VSBuffer.fromString(localize('hydra.agentsMdTemplate', "# Agent instructions\n\nWhat every agent working in this project should know: how to build and test, conventions, things to avoid.\n")));
		}
		await this.editorService.openEditor({ resource: uri, options: { pinned: true } });
		this.notificationService.info(localize('hydra.agentsMdReload', "Agents read AGENTS.md when they start. Reload the harness to give it to this agent now."));
	}
}
