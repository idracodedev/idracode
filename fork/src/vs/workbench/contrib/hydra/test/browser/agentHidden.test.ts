/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IPiHostService } from '../../../../../platform/hydra/common/piHost.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { HydraAgents, isOpenSavedSession, visibleSavedSessions } from '../../browser/hydraAgents.js';

suite('Hydra - hidden agents', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const HIDDEN_KEY = 'hydra.agents.hidden';

	function hydraAgents(storage: InMemoryStorageService, list = async (): Promise<{ sessionFile: string }[]> => []): HydraAgents {
		const piHost = {
			onEvent: Event.None,
			onDidStart: Event.None,
			call: async () => ({ agents: await list() }),
		} as unknown as IPiHostService;
		const workspace = {
			getWorkspace: () => ({ folders: [] }),
			onDidChangeWorkspaceFolders: Event.None,
		} as unknown as IWorkspaceContextService;
		return store.add(new HydraAgents(piHost, storage, workspace));
	}

	suite('HydraAgents', () => {

		test('hides and restores a saved session, persistently and idempotently', async () => {
			const storage = store.add(new InMemoryStorageService());
			const agents = hydraAgents(storage);
			const changes: number[] = [];
			store.add(agents.onDidChange(() => changes.push(changes.length)));

			assert.strictEqual(agents.isHidden('s1.jsonl'), false);
			const saved = { sessionFile: 's1.jsonl', open: false };
			assert.strictEqual(await agents.hideSavedAgent(saved), true);
			const afterHide = changes.length;
			await agents.hideSavedAgent(saved); // already hidden: no new change
			assert.strictEqual(agents.isHidden('s1.jsonl'), true);
			assert.strictEqual(changes.length, afterHide);
			assert.strictEqual(storage.get(HIDDEN_KEY, StorageScope.APPLICATION), '["s1.jsonl"]');

			agents.restoreAgent('s2.jsonl'); // never hidden: nothing happens
			assert.strictEqual(changes.length, afterHide);
			agents.restoreAgent('s1.jsonl');
			assert.strictEqual(agents.isHidden('s1.jsonl'), false);
			assert.strictEqual(storage.get(HIDDEN_KEY, StorageScope.APPLICATION), '[]');
		});

		test('shares the hidden state with a second window through storage', async () => {
			const storage = store.add(new InMemoryStorageService());
			const window1 = hydraAgents(storage);
			const window2 = hydraAgents(storage);

			await window1.hideSavedAgent({ sessionFile: 's1.jsonl', open: false });
			assert.strictEqual(window2.isHidden('s1.jsonl'), true);
			assert.strictEqual(window2.isHidden('s2.jsonl'), false);

			window2.restoreAgent('s1.jsonl');
			assert.strictEqual(window1.isHidden('s1.jsonl'), false);
		});

		test('refuses to hide a stale row if the host now says it is live or cannot respond', async () => {
			const storage = store.add(new InMemoryStorageService());
			const saved = { sessionFile: 's1.jsonl', open: false };
			const agents = hydraAgents(storage, async () => [saved]);
			assert.strictEqual(await agents.hideSavedAgent(saved), false);
			assert.strictEqual(agents.isHidden(saved.sessionFile), false);

			const offline = hydraAgents(storage, async () => { throw new Error('no host'); });
			assert.strictEqual(await offline.hideSavedAgent(saved), false);
			assert.strictEqual(offline.isHidden(saved.sessionFile), false);
		});

		test('reads hidden state a window started with, and guards malformed storage', () => {
			const storage = store.add(new InMemoryStorageService());
			storage.store(HIDDEN_KEY, '[1, null, "s1.jsonl", "s2.jsonl"]', StorageScope.APPLICATION, StorageTarget.MACHINE);
			const agents = hydraAgents(storage);
			assert.strictEqual(agents.isHidden('s1.jsonl'), true);
			assert.strictEqual(agents.isHidden('s2.jsonl'), true);
			// Entries that are not strings are dropped, not kept or thrown on.
			assert.strictEqual(agents.isHidden('1'), false);

			storage.store(HIDDEN_KEY, 'not json', StorageScope.APPLICATION, StorageTarget.MACHINE);
			assert.strictEqual(agents.isHidden('s1.jsonl'), false);
		});
	});

	suite('visibleSavedSessions', () => {

		const sessions = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ sessionFile: `s${n}.jsonl`, open: false }));
		const hidden = (sessionFile: string) => sessionFile === 's1.jsonl' || sessionFile === 's2.jsonl' || sessionFile === 's3.jsonl';
		const live = new Set(['s3.jsonl']);

		test('drops hidden sessions, but never one that is live again', () => {
			assert.deepStrictEqual(visibleSavedSessions(sessions, hidden, live).map(s => s.sessionFile),
				['s3.jsonl', 's4.jsonl', 's5.jsonl', 's6.jsonl', 's7.jsonl', 's8.jsonl']);
		});

		test('filters before the list is cut, so older work resurfaces in the first five', () => {
			const firstFive = visibleSavedSessions(sessions, hidden, live).slice(0, 5);
			assert.deepStrictEqual(firstFive.map(s => s.sessionFile),
				['s3.jsonl', 's4.jsonl', 's5.jsonl', 's6.jsonl', 's7.jsonl']);
		});

		test('shows everything when nothing is hidden', () => {
			assert.strictEqual(visibleSavedSessions(sessions, () => false, live).length, sessions.length);
		});
	});

	suite('isOpenSavedSession', () => {

		test('an agent open in the host or live in a window never hides', () => {
			assert.strictEqual(isOpenSavedSession({ sessionFile: 'a.jsonl', open: true }, new Set()), true);
			assert.strictEqual(isOpenSavedSession({ sessionFile: 'a.jsonl', open: false }, new Set(['a.jsonl'])), true);
			assert.strictEqual(isOpenSavedSession({ sessionFile: 'a.jsonl', open: false }, new Set()), false);
		});
	});
});
