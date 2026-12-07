/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

export const enum HydraCommands {
	setApiKey = 'idra.setApiKey',
	removeApiKey = 'idra.removeApiKey',
	selectModel = 'idra.selectModel',
	newAgent = 'idra.newAgent',
	focusAgent = 'idra.focusAgent',
	openPiSettings = 'idra.openPiSettings',
	showAgents = 'idra.showAgents',
	nextAgent = 'idra.nextAgent',
	previousAgent = 'idra.previousAgent',
	inlineEdit = 'idra.inlineEdit',
	inlineEditAccept = 'idra.inlineEdit.accept',
	inlineEditReject = 'idra.inlineEdit.reject',
	toggleAutocomplete = 'idra.toggleAutocomplete',
	selectPermissionMode = 'idra.selectPermissionMode',
	cyclePermissionMode = 'idra.cyclePermissionMode',
	showProjects = 'idra.showProjects',
	addProject = 'idra.addProject',
	refreshProjects = 'idra.refreshProjects',
	toggleAgentScope = 'idra.toggleAgentScope',
	toggleAgentLayout = 'idra.toggleAgentLayout',
	showHarness = 'idra.showHarness',
	reloadHarness = 'idra.harness.reload',
	inspectRequest = 'idra.harness.inspectRequest',
	showSystemPrompt = 'idra.harness.showSystemPrompt',
	openAgentInTerminal = 'idra.openAgentInTerminal',
	importFromEditor = 'idra.importFromEditor',
}

export const enum HydraSettings {
	model = 'idra.agent.model',
	persistSessions = 'idra.agent.persistSessions',
	includeEditorContext = 'idra.agent.includeEditorContext',
	inlineEditModel = 'idra.inlineEdit.model',
	autocompleteEnabled = 'idra.autocomplete.enabled',
	autocompleteModel = 'idra.autocomplete.model',
	autocompleteDelay = 'idra.autocomplete.debounceMs',
	permissionMode = 'idra.agent.permissionMode',
	reviewModel = 'idra.agent.reviewModel',
	allowedCommands = 'idra.agent.allowedCommands',
	agentScope = 'idra.agent.showAgentsFrom',
	reloadOnSwitch = 'idra.projects.reloadOnSwitch',
	worktree = 'idra.agent.worktree',
	spendLimitPerAgent = 'idra.agent.spendLimitPerAgent',
	spendLimitPerDay = 'idra.agent.spendLimitPerDay',
}

export const HYDRA_AGENT_CONTAINER_ID = 'workbench.view.hydra';

export const HYDRA_PROJECTS_CONTAINER_ID = 'workbench.view.hydraProjects';

export const HYDRA_HARNESS_CONTAINER_ID = 'workbench.view.hydraHarness';
