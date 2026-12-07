/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $ } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { HistoryItem, SubagentRun, SubagentStep } from '../../../../../platform/hydra/common/piHost.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IMarkdownRendererService, MarkdownRendererService } from '../../../../../platform/markdown/browser/markdownRenderer.js';
import { NullOpenerService } from '../../../../../platform/opener/test/common/nullOpenerService.js';
import { describeArgs, describeReview, pathArg, sameSubagent, SubagentRef, SubagentSidebar, SubagentTranscript, SubagentWaitingNotice } from '../../browser/agentSubagents.js';

function step(index: number, overrides: Partial<SubagentStep> = {}): SubagentStep {
	return { index, agent: 'worker', state: 'running', hasTranscript: true, ...overrides };
}

function run(id: string, steps: SubagentStep[], overrides: Partial<SubagentRun> = {}): SubagentRun {
	return { id, mode: 'single', state: 'running', startedAt: 1, updatedAt: 1, steps, ...overrides };
}

interface Row {
	readonly label: string;
	readonly detail: string;
	readonly level: string | null;
	readonly status: string | undefined;
	readonly selected: boolean;
	readonly group: boolean;
}

function rows(element: HTMLElement): Row[] {
	return [...element.querySelectorAll<HTMLElement>('.hydra-subagent-row')].map(row => ({
		label: row.querySelector('.hydra-subagent-label')?.textContent ?? '',
		detail: row.querySelector('.hydra-subagent-detail')?.textContent ?? '',
		level: row.getAttribute('aria-level'),
		status: row.dataset.status,
		selected: row.getAttribute('aria-selected') === 'true',
		group: row.classList.contains('group'),
	}));
}

function rowElements(element: HTMLElement): HTMLElement[] {
	return [...element.querySelectorAll<HTMLElement>('.hydra-subagent-row')];
}

suite('Hydra - subagents', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let container: HTMLElement;

	setup(() => {
		container = $('div');
		mainWindow.document.body.appendChild(container);
	});

	teardown(() => {
		container.remove();
	});

	suite('SubagentSidebar', () => {

		function sidebar(): SubagentSidebar {
			return store.add(new SubagentSidebar(container));
		}

		test('is hidden until the agent has background runs', () => {
			const list = sidebar();
			assert.strictEqual(container.hidden, true);
			assert.strictEqual(list.hasRuns, false);
			assert.deepStrictEqual(rows(container), []);

			list.setRuns([run('a', [step(0)])]);
			assert.strictEqual(container.hidden, false);
			assert.strictEqual(list.hasRuns, true);

			list.setRuns([]);
			assert.strictEqual(container.hidden, true);
		});

		test('lists the main agent, then one row per single run', () => {
			const list = sidebar();
			list.setMain('Fix the login', 'working');
			list.setRuns([
				run('a', [step(0, { model: 'openai-codex/gpt-5.6-luna' })]),
				run('b', [step(0, { agent: 'reviewer', state: 'done' })], { state: 'done' }),
			]);
			assert.deepStrictEqual(rows(container), [
				{ label: 'Fix the login', detail: 'main agent', level: '1', status: 'working', selected: true, group: false },
				{ label: 'worker', detail: 'working · gpt-5.6-luna', level: '2', status: 'working', selected: false, group: false },
				{ label: 'reviewer', detail: 'done', level: '2', status: 'idle', selected: false, group: false },
			]);
		});

		test('shows what each subagent cost, and a group the sum of its steps', () => {
			const list = sidebar();
			list.setRuns([
				run('a', [step(0, { model: 'anthropic/claude-haiku-5-5', cost: 0.042 })]),
				run('c', [step(0, { agent: 'scout', state: 'done', cost: 0.1 }), step(1, { agent: 'planner', cost: 0.25 }), step(2, { agent: 'worker', state: 'queued' })], { mode: 'chain' }),
			]);
			assert.deepStrictEqual(rows(container).slice(1).map(r => r.detail), [
				'working · claude-haiku-5-5 · $0.04',
				'working · $0.35',
				'done · $0.10',
				'working · $0.25',
				'queued',
			]);
		});

		test('names the main agent when it has no title yet', () => {
			const list = sidebar();
			list.setRuns([run('a', [step(0)])]);
			assert.strictEqual(rows(container)[0].label, 'Main agent');
		});

		test('groups the steps of a chain under the run', () => {
			const list = sidebar();
			list.setRuns([run('c', [
				step(0, { agent: 'scout', state: 'done' }),
				step(1, { agent: 'planner', state: 'running' }),
				step(2, { agent: 'worker', state: 'queued' }),
			], { mode: 'chain' })]);
			assert.deepStrictEqual(rows(container).slice(1), [
				{ label: 'chain of 3', detail: 'working', level: '2', status: 'working', selected: false, group: true },
				{ label: 'scout', detail: 'done', level: '3', status: 'idle', selected: false, group: false },
				{ label: 'planner', detail: 'working', level: '3', status: 'working', selected: false, group: false },
				{ label: 'worker', detail: 'queued', level: '3', status: 'idle', selected: false, group: false },
			]);
		});

		test('shows paused and failed steps with the tab dots for waiting and failed', () => {
			const list = sidebar();
			list.setRuns([
				run('p', [step(0, { state: 'paused' })], { state: 'paused' }),
				run('f', [step(0, { state: 'failed' })], { state: 'failed' }),
			]);
			assert.deepStrictEqual(rows(container).slice(1).map(r => [r.detail, r.status]), [['paused', 'waiting'], ['failed', 'failed']]);
		});

		test('puts the task in the row tooltip', () => {
			const list = sidebar();
			list.setRuns([run('a', [step(0, { name: 'worker: write hello.txt', model: 'openai/gpt-5' })])]);
			assert.strictEqual(rowElements(container)[1].title, 'worker: write hello.txt\nworking · gpt-5');
		});

		test('picking a row selects that subagent, or the main agent', () => {
			const list = sidebar();
			list.setRuns([
				run('a', [step(0)]),
				run('c', [step(0, { state: 'done' }), step(1, { agent: 'planner' })], { mode: 'parallel' }),
			]);
			const picked: (SubagentRef | undefined)[] = [];
			store.add(list.onDidSelect(ref => picked.push(ref)));
			const [main, single, group, first, second] = rowElements(container);

			single.click();
			group.click();
			second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
			first.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
			main.click();

			assert.deepStrictEqual(picked, [
				{ runId: 'a', step: 0 },
				{ runId: 'c', step: 1 }, // the group opens the working step
				{ runId: 'c', step: 1 },
				{ runId: 'c', step: 0 },
				undefined,
			]);
		});

		test('a group opens its first step when none is working', () => {
			const list = sidebar();
			list.setRuns([run('c', [step(0, { state: 'done' }), step(1, { state: 'done' })], { mode: 'parallel', state: 'done' })]);
			const picked: (SubagentRef | undefined)[] = [];
			store.add(list.onDidSelect(ref => picked.push(ref)));
			rowElements(container)[1].click();
			assert.deepStrictEqual(picked, [{ runId: 'c', step: 0 }]);
		});

		test('marks the selected subagent, never its group, and keeps it across refreshes', () => {
			const list = sidebar();
			list.setRuns([run('c', [step(0), step(1)], { mode: 'chain' })]);
			assert.deepStrictEqual(rows(container).map(r => r.selected), [true, false, false, false], 'the main agent is shown until a subagent is picked');
			list.setSelected({ runId: 'c', step: 0 });
			assert.deepStrictEqual(rows(container).map(r => r.selected), [false, false, true, false]);
			assert.strictEqual(rowElements(container)[2].tabIndex, 0);

			list.setRuns([run('c', [step(0, { state: 'done' }), step(1)], { mode: 'chain' })]);
			assert.deepStrictEqual(rows(container).map(r => r.selected), [false, false, true, false]);

			list.setSelected(undefined);
			assert.deepStrictEqual(rows(container).map(r => r.selected), [true, false, false, false]);
		});

		test('arrow keys move focus between rows', () => {
			const list = sidebar();
			list.setRuns([run('a', [step(0)]), run('b', [step(0)])]);
			const [main, a, b] = rowElements(container);
			a.focus();
			a.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
			assert.strictEqual(mainWindow.document.activeElement, b);
			b.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
			b.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
			assert.strictEqual(mainWindow.document.activeElement, a);
			a.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
			assert.strictEqual(mainWindow.document.activeElement, main);
		});

		test('knows whether any run is still going', () => {
			const list = sidebar();
			list.setRuns([run('a', [step(0, { state: 'done' })], { state: 'done' })]);
			assert.strictEqual(list.anyRunning, false);
			list.setRuns([run('a', [step(0, { state: 'queued' })], { state: 'queued' })]);
			assert.strictEqual(list.anyRunning, true);
			assert.strictEqual(list.run('a')?.state, 'queued');
			assert.strictEqual(list.run('missing'), undefined);
		});

		test('updates the main row only when it changed', () => {
			const list = sidebar();
			list.setRuns([run('a', [step(0)])]);
			list.setMain('Agent', 'idle');
			const before = rowElements(container)[0];
			list.setMain('Agent', 'idle');
			assert.strictEqual(rowElements(container)[0], before);
			list.setMain('Agent', 'waiting');
			assert.strictEqual(rows(container)[0].status, 'waiting');
		});
	});

	suite('SubagentTranscript', () => {

		const linked: string[] = [];

		function transcript(): SubagentTranscript {
			linked.length = 0;
			const instantiationService = store.add(new TestInstantiationService());
			instantiationService.stub(IMarkdownRendererService, new MarkdownRendererService(NullOpenerService));
			return store.add(instantiationService.createInstance(SubagentTranscript, container, {
				linkifyPath: (_target: HTMLElement, path: string) => linked.push(path),
			}));
		}

		function text(selector: string): string[] {
			return [...container.querySelectorAll(selector)].map(e => e.textContent ?? '');
		}

		test('shows the header, messages and tool calls', () => {
			const view = transcript();
			const history: HistoryItem[] = [
				{ kind: 'user', text: 'write hello.txt' },
				{ kind: 'tool', toolCallId: 't1', toolName: 'write', args: { path: 'hello.txt', content: 'hi' }, result: '', isError: false },
				{ kind: 'tool', toolCallId: 't2', toolName: 'bash', args: { command: 'ls' }, result: '', isError: true },
				{ kind: 'assistant', text: 'Wrote **hello.txt**.' },
			] as HistoryItem[];
			view.render(run('a', [step(0)]), step(0, { state: 'done', model: 'openai/gpt-5', thinking: 'high', toolCount: 2 }), history);

			assert.deepStrictEqual(text('.hydra-subagent-title'), ['worker']);
			assert.strictEqual(container.querySelector<HTMLElement>('.hydra-subagent-title')?.dataset.status, 'idle');
			assert.deepStrictEqual(text('.hydra-subagent-facts'), ['done · openai/gpt-5 · high · 2 tool calls']);
			assert.deepStrictEqual(text('.hydra-user-text'), ['write hello.txt']);
			assert.deepStrictEqual(text('.hydra-step-verb'), ['write', 'bash']);
			assert.deepStrictEqual(text('.hydra-step-target'), ['hello.txt', 'ls']);
			assert.deepStrictEqual(text('.hydra-step-state'), ['', 'failed']);
			assert.strictEqual(container.querySelectorAll('ol.hydra-steps').length, 1, 'consecutive tool calls share a list');
			assert.deepStrictEqual(linked, ['hello.txt']);
			assert.strictEqual(container.querySelector('.hydra-prose strong')?.textContent, 'hello.txt');
			assert.strictEqual(container.querySelector('.hydra-subagent-working'), null);
		});

		test('shows tokens and cost in the header', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0, { state: 'done', tokens: 12_400, cost: 0.031 }), []);
			assert.deepStrictEqual(text('.hydra-subagent-facts'), ['done · 12k tokens · $0.03']);
		});

		test('shows how each tool call was reviewed', () => {
			const view = transcript();
			const tool = (id: string, review?: object, isError = false) => ({ kind: 'tool', toolCallId: id, toolName: 'bash', args: { command: id }, result: '', isError, review });
			view.render(run('a', [step(0)]), step(0), [
				tool('a', { state: 'allowed', by: 'reviewer', reason: 'Only lists files.' }),
				tool('b', { state: 'allowed', by: 'list' }),
				tool('c', { state: 'allowed', by: 'full' }),
				tool('d', { state: 'allowed', by: 'user' }),
				tool('e', { state: 'skipped', by: 'user' }, true),
				tool('f', { state: 'skipped', by: 'reviewer' }, true),
				tool('g', { state: 'reviewing' }),
				tool('h', { state: 'waiting', by: 'user' }),
				tool('i', undefined, true),
			] as HistoryItem[]);
			assert.deepStrictEqual(text('.hydra-step-state'), ['auto-allowed', 'allowed', 'full access', 'you allowed', 'skipped', 'stopped', 'reviewing', 'waiting', 'failed']);
			const states = [...container.querySelectorAll<HTMLElement>('.hydra-step-state')];
			assert.strictEqual(states[0].title, 'The reviewer model allowed this call.\nReviewer: Only lists files.');
			assert.deepStrictEqual([...container.querySelectorAll('.hydra-step')].map(r => r.classList.contains('auto-allowed')), [true, false, false, false, false, false, false, false, false]);
		});

		test('says when a running subagent is still working', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0), [{ kind: 'user', text: 'go' }] as HistoryItem[]);
			assert.deepStrictEqual(text('.hydra-subagent-working'), ['Working…']);
		});

		test('says why there is nothing to show', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0), []);
			assert.deepStrictEqual(text('.hydra-notice'), ['Nothing yet.']);
			view.render(run('a', [step(0)]), step(0, { hasTranscript: false }), []);
			assert.deepStrictEqual(text('.hydra-notice'), ['This subagent has no transcript to show.']);
		});

		test('shows the error a step failed with', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0, { state: 'failed', error: 'model not found' }), []);
			assert.deepStrictEqual(text('.hydra-subagent-header .hydra-error'), ['model not found']);
			assert.strictEqual(container.querySelector<HTMLElement>('.hydra-subagent-title')?.dataset.status, 'failed');
		});

		test('marks where messages were summarized', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0, { state: 'done' }), [{ kind: 'compaction', tokensBefore: 1000 }] as HistoryItem[]);
			assert.deepStrictEqual(text('.hydra-notice'), ['Earlier messages were summarized here.']);
		});

		test('leaves the view alone when nothing changed, and redraws when it did', () => {
			const view = transcript();
			const history = [{ kind: 'user', text: 'go' }] as HistoryItem[];
			view.render(run('a', [step(0)]), step(0), history);
			const header = container.querySelector('.hydra-subagent-header');
			view.render(run('a', [step(0)]), step(0), [...history]);
			assert.strictEqual(container.querySelector('.hydra-subagent-header'), header);
			view.render(run('a', [step(0)]), step(0, { toolCount: 1 }), history);
			assert.notStrictEqual(container.querySelector('.hydra-subagent-header'), header);
		});

		test('clear empties it', () => {
			const view = transcript();
			view.render(run('a', [step(0)]), step(0), []);
			view.clear();
			assert.strictEqual(container.childElementCount, 0);
		});
	});

	suite('SubagentWaitingNotice', () => {

		test('shows only while a subagent is shown and the conversation waits on the user', () => {
			const notice = store.add(new SubagentWaitingNotice(container));
			assert.strictEqual(notice.element.hidden, true);
			notice.update(true, false);
			assert.strictEqual(notice.element.hidden, true);
			notice.update(false, true);
			assert.strictEqual(notice.element.hidden, true);
			notice.update(true, true);
			assert.strictEqual(notice.element.hidden, false);
			notice.update(false, true);
			assert.strictEqual(notice.element.hidden, true);
		});

		test('clicking it asks for the main conversation', () => {
			const notice = store.add(new SubagentWaitingNotice(container));
			let clicks = 0;
			store.add(notice.onDidClick(() => clicks++));
			notice.update(true, true);
			notice.element.click();
			assert.strictEqual(clicks, 1);
		});
	});

	suite('labels', () => {

		test('sameSubagent compares run and step', () => {
			assert.strictEqual(sameSubagent({ runId: 'a', step: 0 }, { runId: 'a', step: 0 }), true);
			assert.strictEqual(sameSubagent({ runId: 'a', step: 0 }, { runId: 'a', step: 1 }), false);
			assert.strictEqual(sameSubagent({ runId: 'a', step: 0 }, undefined), false);
			assert.strictEqual(sameSubagent(undefined, undefined), true);
		});

		test('pathArg reads path or file_path', () => {
			assert.strictEqual(pathArg({ path: 'a.ts' }), 'a.ts');
			assert.strictEqual(pathArg({ file_path: 'b.ts' }), 'b.ts');
			assert.strictEqual(pathArg({ path: 3 }), undefined);
			assert.strictEqual(pathArg(undefined), undefined);
		});

		test('describeReview words each verdict', () => {
			assert.deepStrictEqual(describeReview({ state: 'skipped', by: 'user', reason: 'Deletes files.' }), { label: 'skipped', title: 'You skipped this call.\nReviewer: Deletes files.' });
			assert.deepStrictEqual(describeReview({ state: 'allowed', by: 'list', reason: 'ignored' }), { label: 'allowed', title: 'On your allow-list.' });
			assert.strictEqual(describeReview({ state: 'allowed' })?.label, 'you allowed');
		});

		test('describeArgs shows the target of a tool call', () => {
			assert.strictEqual(describeArgs({ path: 'a.ts', content: 'x' }), 'a.ts');
			assert.strictEqual(describeArgs({ command: 'npm test' }), 'npm test');
			assert.strictEqual(describeArgs({ pattern: 'TODO' }), 'TODO');
			assert.strictEqual(describeArgs(undefined), '');
			assert.strictEqual(describeArgs('text'), '');
		});

		test('describeArgs falls back to short JSON', () => {
			assert.strictEqual(describeArgs({ a: 1 }), '{"a":1}');
			const long = describeArgs({ text: 'x'.repeat(200) });
			assert.strictEqual(long.length, 118);
			assert.ok(long.endsWith('…'));
		});

		test('describeArgs describes subagent calls', () => {
			assert.strictEqual(describeArgs({ agent: 'worker', task: 'write\n  hello.txt' }), 'worker: write hello.txt');
			assert.strictEqual(describeArgs({ agent: 'worker' }), 'worker');
			assert.strictEqual(describeArgs({ tasks: [{ agent: 'scout', task: 'a' }, { agent: 'reviewer', task: 'b' }] }), 'scout, reviewer');
			assert.strictEqual(describeArgs({ chain: [{ agent: 'scout' }, { agent: 'planner' }, { agent: 'worker' }] }), 'scout → planner → worker');
			const long = describeArgs({ agent: 'worker', task: 'y'.repeat(300) });
			assert.strictEqual(long, `worker: ${'y'.repeat(99)}…`);
		});
	});
});
