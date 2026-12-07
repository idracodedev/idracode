/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { basename } from '../../../base/common/path.js';
import { IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { ILogService } from '../../log/common/log.js';
import { readRecentsCommand } from '../common/editorImport.js';

const RECENTS_KEY = 'history.recentlyOpenedPathsList';

/**
 * Reads what VS Code-family editors keep in their global state database,
 * which is SQLite and so out of the workbench's reach. It opens the database
 * read-only (the other editor may be running) and only ever reads the one key.
 */
export class EditorImportMainChannel implements IServerChannel<string> {

	constructor(@ILogService private readonly log: ILogService) { }

	listen<T>(_: string, event: string): Event<T> {
		throw new Error(`Event not found: ${event}`);
	}

	async call<T>(_: string, command: string, arg?: unknown): Promise<T> {
		if (command === readRecentsCommand && Array.isArray(arg)) {
			for (const path of arg) {
				// Only ever an editor's state database, whatever the window asks for.
				if (typeof path === 'string' && basename(path) === 'state.vscdb') {
					const value = await this.readRecents(path);
					if (value) {
						return value as T;
					}
				}
			}
			return undefined as T;
		}
		throw new Error(`Call not found: ${command}`);
	}

	private async readRecents(path: string): Promise<string | undefined> {
		try {
			const sqlite3 = (await import('@vscode/sqlite3')).default;
			return await new Promise<string | undefined>((resolve, reject) => {
				const db = new sqlite3.Database(path, sqlite3.OPEN_READONLY, error => {
					if (error) {
						return reject(error);
					}
					db.get('SELECT value FROM ItemTable WHERE key = ?', [RECENTS_KEY], (error: Error | null, row: { value?: unknown } | undefined) => {
						db.close(() => error ? reject(error) : resolve(typeof row?.value === 'string' ? row.value : row?.value instanceof Buffer ? row.value.toString('utf8') : undefined));
					});
				});
			});
		} catch (error) {
			this.log.info(`[idra] no recently opened list in ${path}: ${error}`);
			return undefined;
		}
	}
}
