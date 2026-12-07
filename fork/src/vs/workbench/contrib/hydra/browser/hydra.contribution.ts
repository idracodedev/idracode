/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IPiHostService, ModelInfo } from '../../../../platform/hydra/common/piHost.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IViewContainersRegistry, IViewsRegistry, ViewContainer, ViewContainerLocation, Extensions as ViewExtensions } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { AuxiliaryBarMaximizedContext } from '../../../common/contextkeys.js';
import { Extensions as WorkbenchExtensions, IConfigurationMigrationRegistry } from '../../../common/configuration.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { AgentViewPane } from './agentView.js';
import { ProjectsViewPane } from './projectsView.js';
import { HarnessViewPane, openHarnessDocument, reloadHarness } from './harnessView.js';
import { IHydraAgents } from './hydraAgents.js';
import './agentChanges.js';
import './agentTerminal.js';
import './editorImport.js';
import './agentChangesEditor.js';
import './autocomplete.js';
import './inlineEdit.js';
import { PiSettingsEditor } from './piSettingsEditor.js';
import { PiSettingsEditorInput } from './piSettingsEditorInput.js';
import { HYDRA_AGENT_CONTAINER_ID, HYDRA_HARNESS_CONTAINER_ID, HYDRA_PROJECTS_CONTAINER_ID, HydraCommands, HydraSettings } from './hydra.js';
import { DEFAULT_PERMISSION_MODE, PERMISSION_MODES, permissionModeInfo } from './permissionModes.js';

const agentIcon = registerIcon('hydra-agent-view-icon', Codicon.commentDiscussion, localize('hydra.agentIcon', "View icon of the Idra agent view."));
const category = localize2('hydra.category', "Idra");

// --- view ---------------------------------------------------------------------------------------

const container: ViewContainer = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: HYDRA_AGENT_CONTAINER_ID,
	title: localize2('hydra.agent', "Agent"),
	icon: agentIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HYDRA_AGENT_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HYDRA_AGENT_CONTAINER_ID,
	hideIfEmpty: true,
	order: 0,
}, ViewContainerLocation.AuxiliaryBar, { doNotRegisterOpenCommand: true });

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([{
	id: AgentViewPane.ID,
	name: localize2('hydra.agent', "Agent"),
	containerIcon: agentIcon,
	containerTitle: container.title.value,
	singleViewPaneContainerTitle: container.title.value,
	ctorDescriptor: new SyncDescriptor(AgentViewPane),
	canToggleVisibility: false,
	canMoveView: true,
	openCommandActionDescriptor: {
		id: HydraCommands.focusAgent,
		title: localize2('idra.focusAgent', "Focus Agent"),
		order: 0,
	},
}], container);

// --- projects ------------------------------------------------------------------------------------

const projectsIcon = registerIcon('hydra-projects-view-icon', Codicon.folderLibrary, localize('hydra.projectsIcon', "View icon of the Idra projects view."));

const projectsContainer: ViewContainer = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: HYDRA_PROJECTS_CONTAINER_ID,
	title: localize2('hydra.projects', "Projects"),
	icon: projectsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HYDRA_PROJECTS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HYDRA_PROJECTS_CONTAINER_ID,
	hideIfEmpty: true,
	order: -1,
}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: true });

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([{
	id: ProjectsViewPane.ID,
	name: localize2('hydra.projects', "Projects"),
	containerIcon: projectsIcon,
	containerTitle: projectsContainer.title.value,
	singleViewPaneContainerTitle: projectsContainer.title.value,
	ctorDescriptor: new SyncDescriptor(ProjectsViewPane),
	canToggleVisibility: false,
	canMoveView: true,
	openCommandActionDescriptor: {
		id: HydraCommands.showProjects,
		title: localize2('idra.showProjects', "Show Projects"),
		order: 0,
	},
}], projectsContainer);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.addProject,
			title: localize2('idra.addProject', "Add Project…"),
			category,
			icon: Codicon.newFolder,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ProjectsViewPane.ID), group: 'navigation', order: 0 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const view = await accessor.get(IViewsService).openView<ProjectsViewPane>(ProjectsViewPane.ID, true);
		await view?.addProject();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.refreshProjects,
			title: localize2('idra.refreshProjects', "Refresh Projects"),
			category,
			icon: Codicon.refresh,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ProjectsViewPane.ID), group: 'navigation', order: 1 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IViewsService).getViewWithId<ProjectsViewPane>(ProjectsViewPane.ID)?.refresh();
	}
});

// --- harness -------------------------------------------------------------------------------------

const harnessIcon = registerIcon('hydra-harness-view-icon', Codicon.layers, localize('hydra.harnessIcon', "View icon of the Idra harness view."));

const harnessContainer: ViewContainer = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: HYDRA_HARNESS_CONTAINER_ID,
	title: localize2('hydra.harness', "Harness"),
	icon: harnessIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HYDRA_HARNESS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HYDRA_HARNESS_CONTAINER_ID,
	hideIfEmpty: true,
	order: 20,
}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: true });

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([{
	id: HarnessViewPane.ID,
	name: localize2('hydra.harness', "Harness"),
	containerIcon: harnessIcon,
	containerTitle: harnessContainer.title.value,
	singleViewPaneContainerTitle: harnessContainer.title.value,
	ctorDescriptor: new SyncDescriptor(HarnessViewPane),
	canToggleVisibility: false,
	canMoveView: true,
	openCommandActionDescriptor: {
		id: HydraCommands.showHarness,
		title: localize2('idra.showHarness', "Show Harness"),
		order: 0,
	},
}], harnessContainer);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.inspectRequest,
			title: localize2('hydra.inspectRequest', "Inspect Last Model Request"),
			category,
			icon: Codicon.json,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', HarnessViewPane.ID), group: 'navigation', order: 0 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await openHarnessDocument(accessor.get(IHydraAgents), accessor.get(IPiHostService), accessor.get(IEditorService), accessor.get(INotificationService), 'last-request.json');
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.showSystemPrompt,
			title: localize2('hydra.showSystemPrompt', "Show Agent System Prompt"),
			category,
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await openHarnessDocument(accessor.get(IHydraAgents), accessor.get(IPiHostService), accessor.get(IEditorService), accessor.get(INotificationService), 'system-prompt.md');
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.reloadHarness,
			title: localize2('hydra.reloadAgentHarness', "Reload Agent Harness"),
			tooltip: localize('hydra.reloadHarnessTooltip', "Reload settings, extensions, skills, prompts and context files. The conversation stays."),
			category,
			icon: Codicon.refresh,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', HarnessViewPane.ID), group: 'navigation', order: 1 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await reloadHarness(accessor.get(IHydraAgents), accessor.get(IPiHostService), accessor.get(INotificationService));
	}
});

// --- pi settings page ---------------------------------------------------------------------------

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(PiSettingsEditor, PiSettingsEditor.ID, localize('hydra.piSettingsEditor', "Idra Settings")),
	[new SyncDescriptor(PiSettingsEditorInput)],
);

class PiSettingsEditorInputSerializer implements IEditorSerializer {
	canSerialize(_input: EditorInput): boolean {
		return true;
	}
	serialize(_input: PiSettingsEditorInput): string {
		return '';
	}
	deserialize(instantiationService: IInstantiationService): PiSettingsEditorInput {
		return instantiationService.createInstance(PiSettingsEditorInput);
	}
}

Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(PiSettingsEditorInput.ID, PiSettingsEditorInputSerializer);

// --- settings -----------------------------------------------------------------------------------

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'hydra',
	title: localize('hydra.settings', "Idra"),
	type: 'object',
	properties: {
		[HydraSettings.model]: {
			type: 'string',
			default: '',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.model', "Model for new agents, as `provider/model-id` (for example `anthropic/claude-sonnet-5-5`). Empty uses pi's default."),
		},
		[HydraSettings.persistSessions]: {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('hydra.persist', "Save agent sessions where pi keeps them, so they can be resumed from the pi CLI too."),
		},
		[HydraSettings.includeEditorContext]: {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('hydra.editorContext', "Tell the agent which file is open, where the cursor is, what is selected and which other tabs are open, with every message."),
		},
		[HydraSettings.permissionMode]: {
			type: 'string',
			enum: PERMISSION_MODES.map(m => m.mode),
			enumItemLabels: PERMISSION_MODES.map(m => m.label),
			enumDescriptions: PERMISSION_MODES.map(m => m.description),
			default: DEFAULT_PERMISSION_MODE,
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.permissionMode', "What the agent may do without asking. Package tools (MCP, subagents, web access...) follow the same rule as shell commands. Entries in `#idra.agent.allowedCommands#` never ask. Switch with Shift+Tab in the agent's message box."),
		},
		[HydraSettings.reviewModel]: {
			type: 'string',
			default: '',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.reviewModel', "Model that reviews shell commands in Auto mode, as `provider/model-id`. A fast, careful one works best. Empty uses the agent's own model."),
		},
		[HydraSettings.allowedCommands]: {
			type: 'array',
			items: { type: 'string' },
			default: [],
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.allowedCommands', "Shell commands the agent may run without asking, such as `npm test` or `git status`. Each covers that command with any arguments, but only on its own: commands that chain (`&&`, `;`), pipe, redirect or substitute always ask. `tool:<name>` allows every call of a pi package's tool, such as `tool:web_search`."),
		},
		[HydraSettings.agentScope]: {
			type: 'string',
			enum: ['all', 'openProjects'],
			enumDescriptions: [
				localize('hydra.agentScopeAll', "Every agent, in any project."),
				localize('hydra.agentScopeOpen', "Agents in the projects open in this window, plus the one shown."),
			],
			default: 'all',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.agentScope', "Which agents the Agent panel shows as tabs. The Projects view always lists every agent."),
		},
		[HydraSettings.worktree]: {
			type: 'string',
			enum: ['off', 'ask', 'always'],
			enumDescriptions: [
				localize('hydra.worktreeOff', "New agents work in the project's checkout. Turn on \"Own worktree\" in the composer for one that should not."),
				localize('hydra.worktreeAskDesc', "Ask when sending the first message to a new agent in a git repository."),
				localize('hydra.worktreeAlways', "New agents in a git repository get a worktree of their own, unless turned off in the composer."),
			],
			default: 'off',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.worktree', "Whether a new agent gets its own git worktree: a separate checkout on a branch `hydra/<name>`, so agents working at the same time don't edit the same files. When it is done, merge it, keep the branch, push it for a pull request or discard it from the Agent panel or the Projects view. Agents can also make worktrees for their subagents themselves, with the `worktree_create` tool."),
		},
		[HydraSettings.spendLimitPerAgent]: {
			type: 'number',
			default: 0,
			minimum: 0,
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.spendLimitPerAgent', "Most an agent may spend, in US dollars at the models' list prices. It is stopped when it goes over, and can be allowed the same amount again. Models used through a subscription login don't count. `0` is no limit."),
		},
		[HydraSettings.spendLimitPerDay]: {
			type: 'number',
			default: 0,
			minimum: 0,
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.spendLimitPerDay', "Most all agents together may spend today, in US dollars at the models' list prices, counting every pi session saved today, also those run in a terminal. Agents stop when it is reached, until midnight or until you raise it. Models used through a subscription login don't count. `0` is no limit."),
		},
		[HydraSettings.reloadOnSwitch]: {
			type: 'boolean',
			default: false,
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.reloadOnSwitch', "Reopen the window when switching to another project in the Projects view, instead of swapping its folder in place. Agents keep running either way."),
		},
		[HydraSettings.inlineEditModel]: {
			type: 'string',
			default: '',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.inlineEditModel', "Model for inline edits (Cmd+K / Ctrl+K in the editor), as `provider/model-id`. Pick a fast one. Empty uses `#idra.agent.model#`."),
		},
		[HydraSettings.autocompleteEnabled]: {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.autocompleteEnabled', "Suggest completions as ghost text while you type, accepted with Tab. Needs `#idra.autocomplete.model#`."),
		},
		[HydraSettings.autocompleteModel]: {
			type: 'string',
			default: '',
			scope: ConfigurationScope.APPLICATION,
			markdownDescription: localize('hydra.autocompleteModel', "Model for autocomplete, as `provider/model-id`. It runs on almost every pause in typing, so pick a small, fast, cheap one (for example `mistral/codestral-latest` or `groq/...`). Empty turns autocomplete off."),
		},
		[HydraSettings.autocompleteDelay]: {
			type: 'number',
			default: 300,
			minimum: 50,
			maximum: 2000,
			scope: ConfigurationScope.APPLICATION,
			description: localize('hydra.autocompleteDelay', "How long to wait after you stop typing before asking for a completion, in milliseconds."),
		},
	},
});

// The agent is pi's, not Copilot's: turn off the built-in chat (Copilot sign-in prompts,
// Copilot/Codex status items, the chat view) by default. Users can still opt back in.
// Before the product was called Idra, its settings were `hydra.*` and its themes Hydra Dark and Light.
const renamedThemes: Record<string, string> = { 'Hydra Dark': 'Idra Dark', 'Hydra Light': 'Idra Light' };
Registry.as<IConfigurationMigrationRegistry>(WorkbenchExtensions.ConfigurationMigration).registerConfigurationMigrations([
	...[
		HydraSettings.model, HydraSettings.persistSessions, HydraSettings.includeEditorContext, HydraSettings.inlineEditModel,
		HydraSettings.autocompleteEnabled, HydraSettings.autocompleteModel, HydraSettings.autocompleteDelay, HydraSettings.permissionMode,
		HydraSettings.reviewModel, HydraSettings.allowedCommands, HydraSettings.agentScope, HydraSettings.reloadOnSwitch,
		HydraSettings.worktree, HydraSettings.spendLimitPerAgent, HydraSettings.spendLimitPerDay,
	].map(key => {
		const old = key.replace(/^idra\./, 'hydra.');
		return {
			key: old,
			includeApplication: true,
			migrateFn: (value: unknown) => [[key, { value }], [old, { value: undefined }]] as [string, { value: unknown }][],
		};
	}),
	...['workbench.colorTheme', 'workbench.preferredDarkColorTheme', 'workbench.preferredLightColorTheme'].map(key => ({
		key,
		migrateFn: (value: unknown) => typeof value === 'string' && renamedThemes[value] ? { value: renamedThemes[value] } : [],
	})),
]);

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerDefaultConfigurations([{
	// Switching projects in place goes through an untitled workspace; don't ask to save it on close.
	overrides: { 'chat.disableAIFeatures': true, 'window.confirmSaveUntitledWorkspace': false },
	source: { id: 'hydra', displayName: 'Idra' },
}]);

// --- commands -----------------------------------------------------------------------------------

async function pickProvider(accessor: ServicesAccessor, placeHolder: string, only?: string[]): Promise<string | undefined> {
	const piHost = accessor.get(IPiHostService);
	const quickInput = accessor.get(IQuickInputService);
	const withKeys = new Set(piHost.getProvidersWithKeys());
	const providers = only ?? await piHost.call('listModels', {}).then(
		r => [...new Set(r.models.map(m => m.provider))].sort(),
		() => [...withKeys],
	);
	const picked = await quickInput.pick(providers.map((p): IQuickPickItem => ({
		label: p,
		description: withKeys.has(p) ? localize('hydra.hasKey', "key stored") : undefined,
	})), { placeHolder });
	return picked?.label;
}

registerAction2(class extends Action2 {
	constructor() {
		super({ id: HydraCommands.setApiKey, title: localize2('idra.setApiKey', "Set API Key"), category, f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const piHost = accessor.get(IPiHostService);
		const quickInput = accessor.get(IQuickInputService);
		const notifications = accessor.get(INotificationService);
		const provider = await pickProvider(accessor, localize('hydra.pickProvider', "Provider to set a key for"));
		if (!provider) {
			return;
		}
		const apiKey = await quickInput.input({
			password: true,
			ignoreFocusLost: true,
			prompt: localize('hydra.keyPrompt', "API key for {0}. Stored in the OS keychain and in pi's auth.json, so the pi CLI can use it too.", provider),
		});
		if (!apiKey) {
			return;
		}
		await piHost.setApiKey(provider, apiKey.trim());
		notifications.info(localize('hydra.keySaved', "Saved the {0} key.", provider));
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: HydraCommands.removeApiKey, title: localize2('idra.removeApiKey', "Remove API Key"), category, f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const piHost = accessor.get(IPiHostService);
		const stored = piHost.getProvidersWithKeys();
		if (stored.length === 0) {
			accessor.get(INotificationService).info(localize('hydra.noKeys', "No API keys are stored."));
			return;
		}
		const provider = await pickProvider(accessor, localize('hydra.pickRemove', "Key to remove"), stored);
		if (provider) {
			await piHost.setApiKey(provider, undefined);
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: HydraCommands.selectModel, title: localize2('idra.selectModel', "Select Model"), category, f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const piHost = accessor.get(IPiHostService);
		const quickInput = accessor.get(IQuickInputService);
		const configuration = accessor.get(IConfigurationService);
		// With an agent open, the pick switches that agent too (pi carries the
		// conversation over); either way it becomes the model for new agents.
		const view = accessor.get(IViewsService).getViewWithId<AgentViewPane>(AgentViewPane.ID);
		const open = view?.currentModel;
		const current = open ? `${open.provider}/${open.id}` : configuration.getValue<string>(HydraSettings.model);

		const { models } = await piHost.call('listModels', { onlyWithKeys: true });
		if (models.length === 0) {
			accessor.get(INotificationService).info(localize('hydra.noModels', "No models available yet. Set an API key first."));
			return;
		}
		type ModelItem = IQuickPickItem & { model: ModelInfo };
		const items = models.map((model): ModelItem => {
			const value = `${model.provider}/${model.id}`;
			return { label: model.name || model.id, description: value, picked: value === current, model };
		});
		const placeHolder = open
			? localize('hydra.pickModelOpen', "Model for this agent and new ones")
			: localize('hydra.newAgentModel', "Model for new agents");
		const picked = await quickInput.pick(items, { placeHolder, matchOnDescription: true });
		if (picked) {
			await configuration.updateValue(HydraSettings.model, `${picked.model.provider}/${picked.model.id}`, ConfigurationTarget.USER);
			await view?.setModel({ provider: picked.model.provider, id: picked.model.id });
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: HydraCommands.selectPermissionMode, title: localize2('idra.selectPermissionMode', "Select Permission Mode"), category, f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const configuration = accessor.get(IConfigurationService);
		const current = permissionModeInfo(configuration.getValue(HydraSettings.permissionMode)).mode;
		type ModeItem = IQuickPickItem & { mode: string };
		const items = PERMISSION_MODES.map((m): ModeItem => ({
			label: `$(${m.icon.id}) ${m.label}`,
			description: m.mode === current ? localize('hydra.modeCurrent', "current") : undefined,
			detail: m.description,
			mode: m.mode,
		}));
		const picked = await accessor.get(IQuickInputService).pick(items, {
			placeHolder: localize('hydra.pickMode', "What the agent may do without asking"),
			activeItem: items.find(i => i.mode === current),
		});
		if (picked) {
			await configuration.updateValue(HydraSettings.permissionMode, picked.mode, ConfigurationTarget.USER);
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: HydraCommands.cyclePermissionMode, title: localize2('idra.cyclePermissionMode', "Next Permission Mode"), category, f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const configuration = accessor.get(IConfigurationService);
		const current = permissionModeInfo(configuration.getValue(HydraSettings.permissionMode));
		const next = PERMISSION_MODES[(PERMISSION_MODES.indexOf(current) + 1) % PERMISSION_MODES.length];
		await configuration.updateValue(HydraSettings.permissionMode, next.mode, ConfigurationTarget.USER);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.newAgent,
			title: localize2('idra.newAgent', "New Agent"),
			category,
			icon: Codicon.add,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', AgentViewPane.ID), group: 'navigation', order: 0 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const view = await accessor.get(IViewsService).openView<AgentViewPane>(AgentViewPane.ID, true);
		await view?.newAgent();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.openPiSettings,
			title: localize2('idra.openPiSettings', "Open Settings"),
			category,
			icon: Codicon.settingsGear,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', AgentViewPane.ID), group: 'navigation', order: 1 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		// The page is a singleton: reuse the open one rather than making an input that would be dropped.
		const editorService = accessor.get(IEditorService);
		const existing = editorService.editors.find((e): e is PiSettingsEditorInput => e instanceof PiSettingsEditorInput);
		await editorService.openEditor(existing ?? new PiSettingsEditorInput(), { pinned: true });
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.toggleAgentScope,
			title: localize2('idra.toggleAgentScope', "Limit Agent Tabs to Open Projects"),
			category,
			f1: true,
			toggled: ContextKeyExpr.equals(`config.${HydraSettings.agentScope}`, 'openProjects'),
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', AgentViewPane.ID), group: '1_agents', order: 0 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const configuration = accessor.get(IConfigurationService);
		const scope = configuration.getValue<string>(HydraSettings.agentScope) === 'openProjects' ? 'all' : 'openProjects';
		await configuration.updateValue(HydraSettings.agentScope, scope, ConfigurationTarget.USER);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.showAgents,
			title: localize2('idra.showAgents', "Show Agents"),
			category,
			icon: Codicon.history,
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', AgentViewPane.ID), group: 'navigation', order: 0.5 },
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const view = await accessor.get(IViewsService).openView<AgentViewPane>(AgentViewPane.ID, true);
		await view?.showAgents();
	}
});

// Agent-only view: the agent fills the window (VS Code's maximized secondary side bar), and
// Cmd+E switches to the code and back. Clicking a file in the transcript brings the editor in
// beside the agent; files an agent opens on its own leave the layout alone.
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.toggleAgentLayout,
			title: localize2('idra.toggleAgentLayout', "Toggle Agent View and Code View"),
			category,
			toggled: AuxiliaryBarMaximizedContext,
			f1: true,
			// Takes Cmd+E from "Find With Selection" (still in the Command Palette and rebindable).
			keybinding: { primary: KeyMod.CtrlCmd | KeyCode.KeyE, weight: KeybindingWeight.WorkbenchContrib + 100 },
			// No button: the secondary side bar's own Maximize button does the same.
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const layout = accessor.get(IWorkbenchLayoutService);
		const views = accessor.get(IViewsService);
		if (layout.isAuxiliaryBarMaximized()) {
			layout.setAuxiliaryBarMaximized(false);
			accessor.get(IEditorService).activeEditorPane?.focus();
			return;
		}
		await views.openView(AgentViewPane.ID, true);
		layout.setAuxiliaryBarMaximized(true);
	}
});

for (const [id, title, step, key] of [
	[HydraCommands.nextAgent, localize2('idra.nextAgent', "Next Agent"), 1, KeyCode.BracketRight],
	[HydraCommands.previousAgent, localize2('idra.previousAgent', "Previous Agent"), -1, KeyCode.BracketLeft],
] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id,
				title,
				category,
				f1: true,
				keybinding: { primary: KeyMod.CtrlCmd | KeyMod.Shift | key, when: ContextKeyExpr.equals('focusedView', AgentViewPane.ID), weight: KeybindingWeight.WorkbenchContrib + 1 },
			});
		}
		async run(accessor: ServicesAccessor): Promise<void> {
			const view = await accessor.get(IViewsService).openView<AgentViewPane>(AgentViewPane.ID, true);
			await view?.nextAgent(step);
		}
	});
}
