/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/path.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { HydraAgentEvent, SessionInfo } from '../../../../platform/hydra/common/piHost.js';

export type AgentStatus = 'idle' | 'working' | 'waiting' | 'failed';

/** An agent open in this window: its session lives in the Pi Host until the user closes it. */
export class LiveAgent {
	/** Approval cards and package questions waiting for the user, by tool call or request id. */
	readonly waiting = new Set<string>();
	running = false;
	failed = false;
	/** Finished or asked something while the user was looking at another agent. */
	unseen = false;

	constructor(public info: SessionInfo, public title: string) { }

	get sessionId(): string {
		return this.info.sessionId;
	}

	get status(): AgentStatus {
		return this.waiting.size > 0 ? 'waiting' : this.running ? 'working' : this.failed ? 'failed' : 'idle';
	}

	/** Follows the agent's events; returns true when it now waits for the user on something new. */
	track(event: HydraAgentEvent): boolean {
		switch (event.type) {
			case 'agentStart':
				this.running = true;
				this.failed = false;
				return false;
			case 'agentEnd':
				this.running = false;
				return false;
			case 'assistantEnd':
				this.failed = !!event.errorMessage && event.stopReason !== 'aborted';
				return false;
			case 'approvalRequest':
				return !this.waiting.has(event.toolCallId) && !!this.waiting.add(event.toolCallId);
			case 'uiRequest':
				return !this.waiting.has(event.requestId) && !!this.waiting.add(event.requestId);
			case 'approvalDismiss':
			case 'subagentToolEnd':
			case 'toolEnd':
				this.waiting.delete(event.toolCallId);
				return false;
			case 'uiDismiss':
				this.waiting.delete(event.requestId);
				return false;
			default:
				return false;
		}
	}
}

const STATUS_LABEL: Record<AgentStatus, string> = {
	idle: localize('hydra.agentIdle', "idle"),
	working: localize('hydra.agentWorking', "working"),
	waiting: localize('hydra.agentWaiting', "needs you"),
	failed: localize('hydra.agentFailed', "stopped with an error"),
};

/** One-line agent title from a message. */
export function shortTitle(text: string | undefined): string {
	const title = (text ?? '').replace(/\s+/g, ' ').trim();
	return title.length > 60 ? title.slice(0, 59) + '…' : title || localize('hydra.untitledAgent', "Untitled agent");
}

/**
 * The strip of agents above the transcript: one tab per live agent, plus
 * "New agent" while a new one is being written. Shows each agent's status
 * (a dot that pulses while it works and turns to an accent when it needs the
 * user) and, with several workspace folders, the project it runs in.
 */
export class AgentTabs extends Disposable {

	private readonly live = new Map<string, LiveAgent>();
	/** The shown agent; undefined while a new one is being written. */
	private current: string | undefined;
	private readonly renderStore = this._register(new DisposableStore());

	private readonly _onDidSelect = this._register(new Emitter<string | undefined>());
	/** A tab was clicked: an agent's session id, or undefined for the new agent. */
	readonly onDidSelect = this._onDidSelect.event;
	private readonly _onDidClose = this._register(new Emitter<string>());
	readonly onDidClose = this._onDidClose.event;
	private readonly _onDidChange = this._register(new Emitter<void>());
	/** An agent was added, removed, or changed status. */
	readonly onDidChange = this._onDidChange.event;
	private readonly _onDidShowHidden = this._register(new Emitter<void>());
	/** The "more in other projects" chip was clicked. */
	readonly onDidShowHidden = this._onDidShowHidden.event;

	/**
	 * @param showProjects Whether tabs name the project their agent runs in.
	 * @param isListed Whether an agent gets a tab; the shown agent always does.
	 */
	constructor(private readonly container: HTMLElement, private readonly showProjects: () => boolean, private readonly isListed: (agent: LiveAgent) => boolean = () => true) {
		super();
		container.setAttribute('role', 'tablist');
		container.setAttribute('aria-label', localize('hydra.agentTabs', "Open agents"));
		this.render();
	}

	get(sessionId: string): LiveAgent | undefined {
		return this.live.get(sessionId);
	}

	get agents(): LiveAgent[] {
		return [...this.live.values()];
	}

	/** The agents with a tab, in tab order. */
	get listed(): LiveAgent[] {
		return this.agents.filter(a => a.sessionId === this.current || this.isListed(a));
	}

	/** Shows the tabs again, after what `isListed` answers changed. */
	refresh(): void {
		this.changed();
	}

	get currentId(): string | undefined {
		return this.current;
	}

	/** Agents waiting for the user, the shown one included. */
	get waitingCount(): number {
		return this.agents.filter(a => a.waiting.size > 0).length;
	}

	add(info: SessionInfo, title: string): LiveAgent {
		let agent = this.live.get(info.sessionId);
		if (agent) {
			agent.info = info;
		} else {
			agent = new LiveAgent(info, title);
			this.live.set(info.sessionId, agent);
		}
		this.changed();
		return agent;
	}

	remove(sessionId: string): void {
		if (this.live.delete(sessionId)) {
			if (this.current === sessionId) {
				this.current = undefined;
			}
			this.changed();
		}
	}

	clear(): void {
		this.live.clear();
		this.current = undefined;
		this.changed();
	}

	setCurrent(sessionId: string | undefined): void {
		this.current = sessionId;
		const agent = sessionId ? this.live.get(sessionId) : undefined;
		if (agent) {
			agent.unseen = false;
		}
		this.changed();
	}

	/** Updates an agent's status from one of its events; true when it newly waits for the user. */
	track(sessionId: string, event: HydraAgentEvent): boolean {
		const agent = this.live.get(sessionId);
		if (!agent) {
			return false;
		}
		const before = agent.status;
		const asks = agent.track(event);
		if (sessionId !== this.current && (asks || (event.type === 'agentEnd'))) {
			agent.unseen = true;
		}
		if (asks || agent.status !== before || event.type === 'agentEnd') {
			this.changed();
		}
		return asks;
	}

	/** The user answered one of the agent's questions. */
	answered(sessionId: string, id: string): void {
		if (this.live.get(sessionId)?.waiting.delete(id)) {
			this.changed();
		}
	}

	private changed(): void {
		this.render();
		this._onDidChange.fire();
	}

	private render(): void {
		this.renderStore.clear();
		clearNode(this.container);
		const agents = this.listed;
		const hidden = this.live.size - agents.length;
		const hiddenWaiting = this.agents.filter(a => !agents.includes(a) && a.waiting.size > 0).length;
		// One agent and nothing else: no strip.
		this.container.hidden = agents.length + (this.current === undefined ? 1 : 0) < 2 && hidden === 0;
		if (this.container.hidden) {
			return;
		}
		const projects = this.showProjects();
		for (const agent of agents) {
			this.renderTab(agent, projects);
		}
		if (this.current === undefined) {
			const draft = append(this.container, $('.hydra-agent-tab.current.draft', { role: 'tab', 'aria-selected': 'true', tabindex: '0' }));
			append(draft, $('span.hydra-agent-title')).textContent = localize('hydra.newAgentTab', "New agent");
		}
		if (hidden > 0) {
			const more = append(this.container, $('button.hydra-agent-more', { type: 'button' }));
			more.textContent = hiddenWaiting > 0
				? localize('hydra.moreAgentsWaiting', "+{0} elsewhere, {1} need you", hidden, hiddenWaiting)
				: localize('hydra.moreAgents', "+{0} elsewhere", hidden);
			more.title = localize('hydra.moreAgentsTitle', "Agents in projects not open in this window. Click to see them in Projects.");
			more.classList.toggle('waiting', hiddenWaiting > 0);
			this.renderStore.add(addDisposableListener(more, EventType.CLICK, () => this._onDidShowHidden.fire()));
		}
	}

	private renderTab(agent: LiveAgent, projects: boolean): void {
		const status = agent.status;
		const isCurrent = agent.sessionId === this.current;
		const project = basename(agent.info.cwd);
		const tab = append(this.container, $('.hydra-agent-tab', {
			role: 'tab',
			tabindex: '0',
			'aria-selected': String(isCurrent),
			title: projects
				? localize('hydra.agentTabTitleProject', "{0} ({1}) in {2}", agent.title, STATUS_LABEL[status], project)
				: localize('hydra.agentTabTitle', "{0} ({1})", agent.title, STATUS_LABEL[status]),
		}));
		tab.classList.toggle('current', isCurrent);
		tab.classList.toggle('unseen', agent.unseen);
		tab.dataset.status = status;
		append(tab, $('span.hydra-agent-dot', { 'aria-hidden': 'true' }));
		append(tab, $('span.hydra-agent-title')).textContent = agent.title;
		if (projects) {
			append(tab, $('span.hydra-agent-project')).textContent = project;
		}
		const close = append(tab, $('button.hydra-agent-close' + ThemeIcon.asCSSSelector(Codicon.close), {
			type: 'button',
			title: localize('hydra.closeAgent', "Close agent"),
			'aria-label': localize('hydra.closeAgentNamed', "Close {0}", agent.title),
		}));
		this.renderStore.add(addDisposableListener(close, EventType.CLICK, e => {
			e.stopPropagation();
			this._onDidClose.fire(agent.sessionId);
		}));
		this.renderStore.add(addDisposableListener(tab, EventType.CLICK, () => this._onDidSelect.fire(agent.sessionId)));
		this.renderStore.add(addDisposableListener(tab, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				this._onDidSelect.fire(agent.sessionId);
			}
		}));
	}
}
