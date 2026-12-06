/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

export const enum HydraCommands {
	setApiKey = 'hydra.setApiKey',
	removeApiKey = 'hydra.removeApiKey',
	selectModel = 'hydra.selectModel',
	newAgent = 'hydra.newAgent',
	focusAgent = 'hydra.focusAgent',
	openPiSettings = 'hydra.openPiSettings',
	showAgents = 'hydra.showAgents',
	nextAgent = 'hydra.nextAgent',
	previousAgent = 'hydra.previousAgent',
	inlineEdit = 'hydra.inlineEdit',
	inlineEditAccept = 'hydra.inlineEdit.accept',
	inlineEditReject = 'hydra.inlineEdit.reject',
	toggleAutocomplete = 'hydra.toggleAutocomplete',
	selectPermissionMode = 'hydra.selectPermissionMode',
	cyclePermissionMode = 'hydra.cyclePermissionMode',
	showProjects = 'hydra.showProjects',
	addProject = 'hydra.addProject',
	refreshProjects = 'hydra.refreshProjects',
	toggleAgentScope = 'hydra.toggleAgentScope',
	toggleAgentLayout = 'hydra.toggleAgentLayout',
	showHarness = 'hydra.showHarness',
	reloadHarness = 'hydra.harness.reload',
	inspectRequest = 'hydra.harness.inspectRequest',
	showSystemPrompt = 'hydra.harness.showSystemPrompt',
}

export const enum HydraSettings {
	model = 'hydra.agent.model',
	persistSessions = 'hydra.agent.persistSessions',
	includeEditorContext = 'hydra.agent.includeEditorContext',
	inlineEditModel = 'hydra.inlineEdit.model',
	autocompleteEnabled = 'hydra.autocomplete.enabled',
	autocompleteModel = 'hydra.autocomplete.model',
	autocompleteDelay = 'hydra.autocomplete.debounceMs',
	permissionMode = 'hydra.agent.permissionMode',
	reviewModel = 'hydra.agent.reviewModel',
	allowedCommands = 'hydra.agent.allowedCommands',
	agentScope = 'hydra.agent.showAgentsFrom',
	reloadOnSwitch = 'hydra.projects.reloadOnSwitch',
	worktree = 'hydra.agent.worktree',
	spendLimitPerAgent = 'hydra.agent.spendLimitPerAgent',
	spendLimitPerDay = 'hydra.agent.spendLimitPerDay',
}

export const HYDRA_AGENT_CONTAINER_ID = 'workbench.view.hydra';

export const HYDRA_PROJECTS_CONTAINER_ID = 'workbench.view.hydraProjects';

export const HYDRA_HARNESS_CONTAINER_ID = 'workbench.view.hydraHarness';
