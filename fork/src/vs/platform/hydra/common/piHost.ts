/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { HostEventMessage, HostMethod, HostParams, HostRequest, HostResponse, HostResults } from './piProtocol.js';

export type { CodeReference, EditorContext, PromptContext, HostEventMessage, HostMethod, HostParams, HostResults, HydraAgentEvent, LoginEvent, LoginEventMessage, ModelInfo, ModelRef, PackageEventMessage, PackageInfo, PackageScope, PackageSearchResult, PermissionMode, ProviderAuth, ProviderInfo, HistoryItem, OpenedSession, SubagentRun, SubagentState, SubagentStep, ToolReview, SavedSession, SessionInfo, LiveSession, SavedProject, ProjectSpend, AgentsEventMessage, WorktreeAction, WorktreeInfo, WorktreeStatus, DefaultsScope, HarnessBudget, HarnessInfo, SessionUsage, SpendLimits, SpendLimitHit, HarnessItem, HarnessTool, ProviderRequestInfo } from './piProtocol.js';

/** IPC channel the Pi Host utility process serves. */
export const piHostChannelName = 'hydraPiHost';

/** Module the workbench forks as the Pi Host utility process. */
export const piHostModuleId = 'vs/platform/hydra/node/piHostMain';

/**
 * What the utility process exposes over IPC. Deliberately tiny: one request
 * method and one event stream, so the protocol lives in `piProtocol.ts`
 * (shared with the standalone `hydra-pi-host` package) and not in IPC glue.
 */
export interface IPiHostChannel {
	readonly onMessage: Event<HostEventMessage>;
	request(request: HostRequest): Promise<HostResponse>;
}

export const IPiHostService = createDecorator<IPiHostService>('hydraPiHostService');

/** Workbench-side handle to the Pi Host. */
export interface IPiHostService {
	readonly _serviceBrand: undefined;

	/** Streaming events for every session in this window. */
	readonly onEvent: Event<HostEventMessage>;

	/** Fires after the host process (re)started. Sessions from before are gone. */
	readonly onDidStart: Event<void>;

	call<M extends HostMethod>(method: M, ...params: HostParams<M> extends undefined ? [] : [HostParams<M>]): Promise<HostResults[M]>;

	/** BYOK: store a key in the OS keychain and hand it to pi. `undefined` removes it. */
	setApiKey(provider: string, apiKey: string | undefined): Promise<void>;

	/** Providers that have a key stored by Hydra. */
	getProvidersWithKeys(): string[];
}
