/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableMap } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { displayPath } from './editorContext.js';

/** One stretch of edits in one place, as the lines before and after. */
export interface EditHunk {
	path: string;
	/** First changed line, in the file as it was before. */
	line: number;
	before: string[];
	after: string[];
}

const SCHEMES = new Set<string>([Schemas.file, Schemas.untitled, Schemas.vscodeRemote]);
const MAX_HUNKS = 6;
const MAX_HUNK_LINES = 12;
/** Edits further apart than this many lines start a new hunk. */
const NEARBY_LINES = 8;
/** Larger files are not tracked: each change keeps a copy of the text. */
const MAX_FILE_CHARS = 1_000_000;

/**
 * What the user changed lately, across files: the signal that lets a model
 * guess the next edit (a renamed parameter means its uses change next).
 * Consecutive edits close together count as one hunk, taken as a diff of the
 * text before the first of them and after the last.
 */
export class EditHistory extends Disposable {

	private readonly hunks: EditHunk[] = [];
	/** The text of each tracked file after its latest change. */
	private readonly texts = new Map<string, string>();
	private readonly listeners = this._register(new DisposableMap<string>());
	/** The hunk still being typed. */
	private current: { key: string; path: string; snapshot: string; line: number } | undefined;

	constructor(
		@IModelService modelService: IModelService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super();
		for (const model of modelService.getModels()) {
			this.track(model);
		}
		this._register(modelService.onModelAdded(model => this.track(model)));
		this._register(modelService.onModelRemoved(model => {
			const key = model.uri.toString();
			if (this.current?.key === key) {
				this.finish();
			}
			this.listeners.deleteAndDispose(key);
			this.texts.delete(key);
		}));
	}

	/** Recent hunks, oldest first, including the one being typed. */
	recent(): EditHunk[] {
		const open = this.current && diff(this.current.path, this.current.snapshot, this.texts.get(this.current.key) ?? '');
		return open ? [...this.hunks, open] : [...this.hunks];
	}

	private track(model: ITextModel): void {
		if (!SCHEMES.has(model.uri.scheme) || model.getValueLength() > MAX_FILE_CHARS) {
			return;
		}
		const key = model.uri.toString();
		this.texts.set(key, model.getValue());
		this.listeners.set(key, model.onDidChangeContent(e => {
			if (e.isFlush) {
				// Reloaded from disk or replaced wholesale: not an edit.
				if (this.current?.key === key) {
					this.current = undefined;
				}
				this.texts.set(key, model.getValue());
				return;
			}
			const line = e.changes[0]?.range.startLineNumber ?? 1;
			const current = this.current;
			if (!current || current.key !== key || Math.abs(line - current.line) > NEARBY_LINES) {
				this.finish();
				this.current = { key, path: displayPath(this.workspace, model.uri), snapshot: this.texts.get(key) ?? '', line };
			} else {
				current.line = line;
			}
			this.texts.set(key, model.getValue());
		}));
	}

	private finish(): void {
		const current = this.current;
		this.current = undefined;
		const hunk = current && diff(current.path, current.snapshot, this.texts.get(current.key) ?? '');
		if (hunk) {
			this.hunks.push(hunk);
			if (this.hunks.length > MAX_HUNKS) {
				this.hunks.shift();
			}
		}
	}
}

/** The changed lines between two versions of a file, or `undefined` when nothing changed. */
export function diff(path: string, before: string, after: string): EditHunk | undefined {
	if (before === after) {
		return undefined;
	}
	const a = before.split(/\r?\n/);
	const b = after.split(/\r?\n/);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) {
		start++;
	}
	let end = 0;
	while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) {
		end++;
	}
	const removed = a.slice(start, a.length - end);
	const added = b.slice(start, b.length - end);
	if (removed.length === 0 && added.length === 0) {
		return undefined;
	}
	return { path, line: start + 1, before: removed.slice(0, MAX_HUNK_LINES), after: added.slice(0, MAX_HUNK_LINES) };
}

/** Hunks as a unified-diff-like block for a prompt. */
export function formatHunks(hunks: readonly EditHunk[]): string {
	return hunks.map(h => [
		`--- ${h.path}:${h.line}`,
		...h.before.map(l => `-${l}`),
		...h.after.map(l => `+${l}`),
	].join('\n')).join('\n');
}
