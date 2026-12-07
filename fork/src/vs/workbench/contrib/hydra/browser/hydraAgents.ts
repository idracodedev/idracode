/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IPiHostService, LiveSession, SavedSession, SessionInfo } from '../../../../platform/hydra/common/piHost.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { projectOf } from './worktrees.js';

export const IHydraAgents = createDecorator<IHydraAgents>('hydraAgents');

/**
 * What runs where, app-wide: the agents open in the Pi Host (in any window
 * and any project) and the projects the user works on. Projects are folders
 * the user opened in Hydra, added by hand, or had an agent run in; the list
 * is shared by all windows.
 */
export interface IHydraAgents {
	readonly _serviceBrand: undefined;
	/** The agents or the projects changed. */
	readonly onDidChange: Event<void>;
	readonly agents: readonly LiveSession[];
	/** This window's folders first, then the others, most recently added first. */
	readonly projects: readonly string[];
	/** Whether `path` is one of this window's folders. */
	isOpenHere(path: string): boolean;
	addProject(path: string): void;
	/** Takes a project off the list (it comes back while open or while agents run in it). */
	removeProject(path: string): void;
	refresh(): Promise<void>;
	/** Whether the user hid this saved session from the agent lists. */
	isHidden(sessionFile: string): boolean;
	/** Hide a saved session from the agent lists. Reversible; the session and its history are untouched. */
	hideSavedAgent(saved: Pick<SavedSession, 'sessionFile' | 'open'>): Promise<boolean>;
	/** Put a hidden saved session back on the agent lists. */
	restoreAgent(sessionFile: string): void;
	/** The agent this window's agent view shows. */
	readonly focused: SessionInfo | undefined;
	readonly onDidChangeFocused: Event<SessionInfo | undefined>;
	setFocused(session: SessionInfo | undefined): void;
}

const PROJECTS_KEY = 'hydra.projects';
/** Saved sessions hidden from the agent lists, by sessionFile. */
const HIDDEN_KEY = 'hydra.agents.hidden';

/** Saved sessions a list shows: the ones the user did not hide, or a hidden one that is live again (opened after being hidden). */
export function visibleSavedSessions<T extends { readonly sessionFile: string; readonly open?: boolean }>(sessions: readonly T[], isHidden: (sessionFile: string) => boolean, liveFiles: ReadonlySet<string>): T[] {
	return sessions.filter(s => !isHidden(s.sessionFile) || isOpenSavedSession(s, liveFiles));
}

/** Whether a saved session is open right now: live in some window, or open in the host. Such an agent never hides. */
export function isOpenSavedSession<T extends { readonly sessionFile: string; readonly open?: boolean }>(saved: T, liveFiles: ReadonlySet<string>): boolean {
	return !!saved.open || liveFiles.has(saved.sessionFile);
}

/** Agent events that change what the list shows (busy, waiting). */
const STATUS_EVENTS = new Set(['agentStart', 'agentEnd', 'approvalRequest', 'approvalDismiss', 'uiRequest', 'uiDismiss', 'toolEnd', 'subagentToolEnd']);

class HydraAgents extends Disposable implements IHydraAgents {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	private readonly _onDidChangeFocused = this._register(new Emitter<SessionInfo | undefined>());
	readonly onDidChangeFocused = this._onDidChangeFocused.event;
	private _focused: SessionInfo | undefined;

	private _agents: LiveSession[] = [];
	private saved: string[];
	private hidden: string[];
	private readonly refreshScheduler = this._register(new RunOnceScheduler(() => void this.refresh(), 150));

	constructor(
		@IPiHostService private readonly piHost: IPiHostService,
		@IStorageService private readonly storage: IStorageService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super();
		this.saved = this.load();
		this.hidden = this.loadHidden();
		this._register(this.storage.onDidChangeValue(StorageScope.APPLICATION, PROJECTS_KEY, this._store)(() => {
			this.saved = this.load();
			this._onDidChange.fire();
		}));
		this._register(this.storage.onDidChangeValue(StorageScope.APPLICATION, HIDDEN_KEY, this._store)(() => {
			this.hidden = this.loadHidden();
			this._onDidChange.fire();
		}));
		this._register(this.workspace.onDidChangeWorkspaceFolders(() => this.rememberOpenFolders()));
		this._register(this.piHost.onEvent(e => {
			if (e.event === 'agents' || (e.event === 'session' && STATUS_EVENTS.has(e.data.type))) {
				this.refreshScheduler.schedule();
			}
		}));
		this._register(this.piHost.onDidStart(() => this.refreshScheduler.schedule(0)));
		this.rememberOpenFolders();
		void this.refresh();
	}

	get agents(): readonly LiveSession[] {
		return this._agents;
	}

	get projects(): readonly string[] {
		const here = this.openFolders();
		const all = [...here, ...this.saved, ...this._agents.map(projectOf)];
		return [...new Set(all)];
	}

	get focused(): SessionInfo | undefined {
		return this._focused;
	}

	setFocused(session: SessionInfo | undefined): void {
		const changed = session?.sessionId !== this._focused?.sessionId || session?.model?.id !== this._focused?.model?.id;
		this._focused = session;
		if (changed) {
			this._onDidChangeFocused.fire(session);
		}
	}

	isOpenHere(path: string): boolean {
		return this.openFolders().includes(path);
	}

	addProject(path: string): void {
		this.save([path, ...this.saved.filter(p => p !== path)]);
	}

	removeProject(path: string): void {
		this.save(this.saved.filter(p => p !== path));
	}

	isHidden(sessionFile: string): boolean {
		return this.hidden.includes(sessionFile);
	}

	async hideSavedAgent({ sessionFile, open }: Pick<SavedSession, 'sessionFile' | 'open'>): Promise<boolean> {
		if (open || this._agents.some(agent => agent.sessionFile === sessionFile)) {
			return false;
		}
		try {
			const { agents } = await this.piHost.call('listAgents');
			if (agents.some(agent => agent.sessionFile === sessionFile) || this._agents.some(agent => agent.sessionFile === sessionFile)) {
				return false;
			}
		} catch {
			return false; // Don't hide when the host can't confirm the agent is closed.
		}
		if (!this.isHidden(sessionFile)) {
			this.saveHidden([...this.hidden, sessionFile]);
		}
		return true;
	}

	restoreAgent(sessionFile: string): void {
		if (this.hidden.includes(sessionFile)) {
			this.saveHidden(this.hidden.filter(f => f !== sessionFile));
		}
	}

	async refresh(): Promise<void> {
		try {
			const { agents } = await this.piHost.call('listAgents');
			this._agents = agents;
			// Projects agents ran in stay on the list after the agents close.
			const unknown = agents.map(projectOf).filter(cwd => !this.saved.includes(cwd));
			if (unknown.length > 0) {
				this.save([...new Set(unknown), ...this.saved]);
			}
			this._onDidChange.fire();
		} catch {
			// The host isn't up yet; onDidStart refreshes.
		}
	}

	private openFolders(): string[] {
		return this.workspace.getWorkspace().folders.filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
	}

	private rememberOpenFolders(): void {
		const missing = this.openFolders().filter(p => !this.saved.includes(p));
		if (missing.length > 0) {
			this.save([...missing, ...this.saved]);
		} else {
			this._onDidChange.fire();
		}
	}

	private load(): string[] {
		try {
			const value = JSON.parse(this.storage.get(PROJECTS_KEY, StorageScope.APPLICATION, '[]'));
			return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
		} catch {
			return [];
		}
	}

	private save(projects: string[]): void {
		this.saved = projects;
		this.storage.store(PROJECTS_KEY, JSON.stringify(projects), StorageScope.APPLICATION, StorageTarget.MACHINE);
		this._onDidChange.fire();
	}

	private loadHidden(): string[] {
		try {
			const value = JSON.parse(this.storage.get(HIDDEN_KEY, StorageScope.APPLICATION, '[]'));
			return Array.isArray(value) ? value.filter((f): f is string => typeof f === 'string') : [];
		} catch {
			return [];
		}
	}

	private saveHidden(files: string[]): void {
		this.hidden = files;
		this.storage.store(HIDDEN_KEY, JSON.stringify(files), StorageScope.APPLICATION, StorageTarget.MACHINE);
		this._onDidChange.fire();
	}
}

registerSingleton(IHydraAgents, HydraAgents, InstantiationType.Delayed);
export { HydraAgents };
