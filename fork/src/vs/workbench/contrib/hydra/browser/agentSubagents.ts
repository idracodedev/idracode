/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { fromNow } from '../../../../base/common/date.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { HistoryItem, SubagentRun, SubagentState, SubagentStep, ToolReview } from '../../../../platform/hydra/common/piHost.js';
import { ProseHooks, StreamingMarkdown } from './agentProse.js';
import { renderWithPills } from './promptInput.js';
import { formatCost, formatTokens } from './usageFormat.js';

/** A subagent of the open agent: one step of one of its background runs. */
export interface SubagentRef {
	readonly runId: string;
	readonly step: number;
}

export function sameSubagent(a: SubagentRef | undefined, b: SubagentRef | undefined): boolean {
	return a?.runId === b?.runId && a?.step === b?.step;
}

const STATE_LABEL: Record<SubagentState, string> = {
	queued: localize('hydra.subagentQueued', "queued"),
	running: localize('hydra.subagentRunning', "working"),
	paused: localize('hydra.subagentPaused', "paused"),
	done: localize('hydra.subagentDone', "done"),
	failed: localize('hydra.subagentFailed', "failed"),
	stopped: localize('hydra.subagentStopped', "stopped"),
};

/** The dot the agent tabs use, by subagent state. */
const DOT_STATUS: Record<SubagentState, string> = {
	queued: 'idle',
	running: 'working',
	paused: 'waiting',
	done: 'idle',
	failed: 'failed',
	stopped: 'idle',
};

/** `provider/id` without the provider. */
function shortModel(model: string | undefined): string | undefined {
	return model?.slice(model.indexOf('/') + 1);
}

/** What a run's steps cost together, if any has a cost. */
function runCost(run: SubagentRun | undefined): number | undefined {
	const costs = run?.steps.map(s => s.cost).filter((c): c is number => c !== undefined) ?? [];
	return costs.length ? costs.reduce((a, b) => a + b, 0) : undefined;
}

/** What a step was asked to do, from pi-subagents' session name ("worker: Implement ..."). */
function taskOf(step: SubagentStep): string | undefined {
	const name = step.name;
	if (!name) {
		return undefined;
	}
	const prefix = `${step.agent}: `;
	return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

const MODE_LABEL: Record<string, string> = {
	chain: localize('hydra.subagentChain', "chain"),
	parallel: localize('hydra.subagentParallel', "parallel"),
};

/**
 * The column beside the transcript that lists the open agent and the
 * background subagents it started, each with its state. Picking one shows its
 * transcript; picking the main agent goes back to the conversation.
 */
export class SubagentSidebar extends Disposable {

	private runs: SubagentRun[] = [];
	private selected: SubagentRef | undefined;
	private main: { title: string; status: string } = { title: '', status: 'idle' };
	private readonly renderStore = this._register(new DisposableStore());

	private readonly _onDidSelect = this._register(new Emitter<SubagentRef | undefined>());
	/** A row was picked: a subagent, or undefined for the main agent. */
	readonly onDidSelect = this._onDidSelect.event;

	constructor(private readonly element: HTMLElement) {
		super();
		element.setAttribute('role', 'tree');
		element.setAttribute('aria-label', localize('hydra.subagentsLabel', "Agent and its subagents"));
		this.render();
	}

	get hasRuns(): boolean {
		return this.runs.length > 0;
	}

	get anyRunning(): boolean {
		return this.runs.some(r => r.state === 'running' || r.state === 'queued');
	}

	run(id: string): SubagentRun | undefined {
		return this.runs.find(r => r.id === id);
	}

	setRuns(runs: SubagentRun[]): void {
		this.runs = runs;
		this.render();
	}

	setMain(title: string, status: string): void {
		if (this.main.title !== title || this.main.status !== status) {
			this.main = { title, status };
			this.render();
		}
	}

	setSelected(ref: SubagentRef | undefined): void {
		this.selected = ref;
		this.render();
	}

	private render(): void {
		this.renderStore.clear();
		clearNode(this.element);
		this.element.hidden = this.runs.length === 0;
		if (this.element.hidden) {
			return;
		}
		this.row(1, this.main.title || localize('hydra.mainAgent', "Main agent"), localize('hydra.mainAgentDetail', "main agent"), this.main.status, undefined);
		for (const run of this.runs) {
			if (run.steps.length <= 1) {
				const step = run.steps[0];
				this.row(2, step?.agent ?? 'subagent', this.detail(run, step), DOT_STATUS[step?.state ?? run.state], { runId: run.id, step: 0 }, step && taskOf(step));
				continue;
			}
			const mode = MODE_LABEL[run.mode] ?? run.mode;
			// The group opens the step that is working, or the first.
			const working = run.steps.find(s => s.state === 'running') ?? run.steps[0];
			this.row(2, localize('hydra.subagentGroup', "{0} of {1}", mode, run.steps.length), this.detail(run, undefined), DOT_STATUS[run.state], { runId: run.id, step: working.index }, undefined, true);
			for (const step of run.steps) {
				this.row(3, step.agent, this.detail(undefined, step), DOT_STATUS[step.state], { runId: run.id, step: step.index }, taskOf(step));
			}
		}
	}

	private detail(run: SubagentRun | undefined, step: SubagentStep | undefined): string {
		const parts = [STATE_LABEL[step?.state ?? run?.state ?? 'queued']];
		const model = shortModel(step?.model);
		if (model) {
			parts.push(model);
		}
		// A group shows what all its steps cost.
		const cost = step ? step.cost : runCost(run);
		if (cost) {
			parts.push(formatCost(cost));
		}
		return parts.join(' · ');
	}

	private row(level: number, label: string, detail: string, status: string, ref: SubagentRef | undefined, task?: string, group = false): void {
		const selected = !group && sameSubagent(ref, this.selected);
		const row = append(this.element, $('.hydra-subagent-row', {
			role: 'treeitem',
			tabindex: selected ? '0' : '-1',
			'aria-level': String(level),
			'aria-selected': String(selected),
		}));
		row.classList.toggle('selected', selected);
		row.classList.toggle('group', group);
		row.dataset.status = status;
		row.style.paddingLeft = `${6 + (level - 1) * 12}px`;
		append(row, $('span.hydra-agent-dot', { 'aria-hidden': 'true' }));
		const text = append(row, $('.hydra-subagent-text'));
		append(text, $('span.hydra-subagent-label')).textContent = label;
		append(text, $('span.hydra-subagent-detail')).textContent = detail;
		row.title = task ? `${label}: ${task}\n${detail}` : `${label}\n${detail}`;
		const pick = () => this._onDidSelect.fire(ref);
		this.renderStore.add(addDisposableListener(row, EventType.CLICK, pick));
		this.renderStore.add(addDisposableListener(row, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				pick();
			} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				e.preventDefault();
				const sibling = (e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null;
				sibling?.focus();
			}
		}));
	}
}

/**
 * Approvals and questions, a subagent's too, wait in the main conversation.
 * While a subagent is shown this points there, so a waiting run does not look like a working one.
 */
export class SubagentWaitingNotice extends Disposable {

	readonly element: HTMLButtonElement;

	private readonly _onDidClick = this._register(new Emitter<void>());
	/** The user wants the main conversation back. */
	readonly onDidClick = this._onDidClick.event;

	constructor(parent: HTMLElement) {
		super();
		this.element = append(parent, $('button.hydra-subagent-waiting', { type: 'button' })) as HTMLButtonElement;
		this.element.textContent = localize('hydra.subagentWaiting', "Waiting for your answer in the main conversation. Show it");
		this.element.hidden = true;
		this._register(addDisposableListener(this.element, EventType.CLICK, () => this._onDidClick.fire()));
	}

	update(subagentShown: boolean, waiting: boolean): void {
		this.element.hidden = !(subagentShown && waiting);
	}
}

export interface SubagentTranscriptHooks extends ProseHooks {
	/** Turns a tool's path argument into a link to the file. */
	readonly linkifyPath: (target: HTMLElement, path: string) => void;
}

/** A subagent's conversation, read-only, in place of the main transcript. */
export class SubagentTranscript extends Disposable {

	private readonly store = this._register(new DisposableStore());
	private shown: string | undefined;

	constructor(
		readonly element: HTMLElement,
		private readonly hooks: SubagentTranscriptHooks,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
	) {
		super();
	}

	clear(): void {
		this.shown = undefined;
		this.store.clear();
		clearNode(this.element);
	}

	/** Draws the subagent, unless nothing about it changed since the last time. */
	render(run: SubagentRun, step: SubagentStep, history: HistoryItem[]): void {
		const key = JSON.stringify([run.id, step, history]);
		if (key === this.shown) {
			return;
		}
		const sameRun = this.shown !== undefined && this.element.dataset.subagent === `${run.id}:${step.index}`;
		const atEnd = this.element.scrollHeight - this.element.scrollTop - this.element.clientHeight < 40;
		const scrollTop = this.element.scrollTop;
		this.clear();
		this.shown = key;
		this.element.dataset.subagent = `${run.id}:${step.index}`;

		const header = append(this.element, $('.hydra-subagent-header'));
		const title = append(header, $('.hydra-subagent-title'));
		append(title, $('span.hydra-agent-dot', { 'aria-hidden': 'true' }));
		title.dataset.status = DOT_STATUS[step.state];
		append(title, $('span')).textContent = step.agent;
		const facts = [STATE_LABEL[step.state]];
		if (step.model) {
			facts.push(step.thinking ? `${step.model} · ${step.thinking}` : step.model);
		}
		if (step.toolCount) {
			facts.push(localize('hydra.subagentTools', "{0} tool calls", step.toolCount));
		}
		if (step.tokens) {
			facts.push(localize('hydra.subagentTokens', "{0} tokens", formatTokens(step.tokens)));
		}
		if (step.cost !== undefined) {
			facts.push(formatCost(step.cost));
		}
		if (step.updatedAt) {
			facts.push(fromNow(step.updatedAt, true));
		}
		append(header, $('.hydra-subagent-facts')).textContent = facts.join(' · ');
		if (step.error) {
			append(header, $('.hydra-error')).textContent = step.error;
		}

		let steps: HTMLElement | undefined;
		for (const item of history) {
			switch (item.kind) {
				case 'user':
					steps = undefined;
					renderWithPills(append(append(this.element, $('.hydra-user')), $('.hydra-user-text')), item.text);
					break;
				case 'assistant': {
					steps = undefined;
					const prose = this.store.add(this.instantiationService.createInstance(StreamingMarkdown, append(this.element, $('.hydra-prose')), () => undefined, this.hooks));
					prose.append(item.text);
					prose.flush();
					break;
				}
				case 'compaction':
					steps = undefined;
					append(this.element, $('.hydra-notice')).textContent = localize('hydra.subagentCompacted', "Earlier messages were summarized here.");
					break;
				case 'tool': {
					steps ??= append(this.element, $('ol.hydra-steps'));
					const row = append(steps, $('li.hydra-step'));
					row.classList.toggle('error', item.isError);
					append(row, $('span.hydra-step-verb')).textContent = item.toolName;
					const target = append(row, $('span.hydra-step-target'));
					target.textContent = describeArgs(item.args);
					const path = pathArg(item.args);
					if (path) {
						this.hooks.linkifyPath(target, path);
					}
					const state = append(row, $('span.hydra-step-state'));
					const review = item.review && describeReview(item.review);
					if (review) {
						row.classList.toggle('auto-allowed', item.review?.state === 'allowed' && item.review.by === 'reviewer');
						state.textContent = review.label;
						state.title = review.title;
					} else {
						state.textContent = item.isError ? localize('hydra.failed', "failed") : '';
					}
					break;
				}
			}
		}
		if (history.length === 0) {
			append(this.element, $('.hydra-notice')).textContent = step.hasTranscript
				? localize('hydra.subagentNothingYet', "Nothing yet.")
				: localize('hydra.subagentNoTranscript', "This subagent has no transcript to show.");
		} else if (step.state === 'running') {
			append(this.element, $('.hydra-subagent-working')).textContent = localize('hydra.subagentWorkingNow', "Working…");
		}
		this.element.scrollTop = sameRun && !atEnd ? scrollTop : this.element.scrollHeight;
	}
}

/** How a subagent's tool call was let through or stopped, for its row: a short label and a longer tooltip. */
export function describeReview(review: ToolReview): { label: string; title: string } | undefined {
	const why = review.reason ? `\n${localize('hydra.reviewReason', "Reviewer: {0}", review.reason)}` : '';
	switch (review.state) {
		case 'reviewing':
			return { label: localize('hydra.reviewing', "reviewing"), title: localize('hydra.reviewingTitle', "The reviewer model is checking this call.") };
		case 'waiting':
			return { label: localize('hydra.waiting', "waiting"), title: localize('hydra.reviewWaitingTitle', "Waiting for your answer in the main conversation.") + why };
		case 'skipped':
			return review.by === 'user'
				? { label: localize('hydra.reviewSkipped', "skipped"), title: localize('hydra.reviewSkippedTitle', "You skipped this call.") + why }
				: { label: localize('hydra.reviewStopped', "stopped"), title: localize('hydra.reviewStoppedTitle', "This call was stopped before it ran.") + why };
		case 'allowed':
			switch (review.by) {
				case 'reviewer':
					return { label: localize('hydra.autoAllowed', "auto-allowed"), title: localize('hydra.reviewAllowedTitle', "The reviewer model allowed this call.") + why };
				case 'list':
					return { label: localize('hydra.reviewListed', "allowed"), title: localize('hydra.reviewListedTitle', "On your allow-list.") };
				case 'full':
					return { label: localize('hydra.reviewFull', "full access"), title: localize('hydra.reviewFullTitle', "Full access: calls run without a check.") };
				default:
					return { label: localize('hydra.reviewApproved', "you allowed"), title: localize('hydra.reviewApprovedTitle', "You allowed this call.") + why };
			}
	}
}

export function pathArg(args: unknown): string | undefined {
	const a = args as Record<string, unknown> | undefined;
	const path = a?.path ?? a?.file_path;
	return typeof path === 'string' ? path : undefined;
}

/** A tool call's arguments in one line: its target, or what a subagent was asked to do. */
export function describeArgs(args: unknown): string {
	if (!args || typeof args !== 'object') {
		return '';
	}
	const a = args as Record<string, unknown>;
	for (const key of ['path', 'file_path', 'command', 'pattern', 'query', 'url']) {
		if (typeof a[key] === 'string') {
			return a[key] as string;
		}
	}
	const subagent = describeSubagent(a);
	if (subagent) {
		return subagent;
	}
	const json = JSON.stringify(args);
	return json.length > 120 ? json.slice(0, 117) + '…' : json;
}

/** pi-subagents' `subagent` tool: `{agent, task}`, or `tasks`/`chain` lists of them. */
function describeSubagent(a: Record<string, unknown>): string | undefined {
	const one = (value: unknown): string | undefined => {
		const v = value as { agent?: unknown; task?: unknown } | undefined;
		return typeof v?.agent === 'string' ? v.agent : undefined;
	};
	const trim = (text: string) => {
		const line = text.replace(/\s+/g, ' ').trim();
		return line.length > 100 ? line.slice(0, 99) + '…' : line;
	};
	if (typeof a.agent === 'string') {
		return typeof a.task === 'string' ? `${a.agent}: ${trim(a.task)}` : a.agent;
	}
	for (const key of ['tasks', 'chain']) {
		const list = a[key];
		if (Array.isArray(list) && list.length) {
			const agents = list.map(one).filter((x): x is string => !!x);
			if (agents.length) {
				return trim(agents.join(key === 'chain' ? ' → ' : ', '));
			}
		}
	}
	return undefined;
}
