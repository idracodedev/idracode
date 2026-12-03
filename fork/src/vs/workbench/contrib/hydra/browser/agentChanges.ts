/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ResourceMap } from '../../../../base/common/map.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IUserDataProfilesService } from '../../../../platform/userDataProfile/common/userDataProfile.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';

export const IHydraAgentChanges = createDecorator<IHydraAgentChanges>('hydraAgentChanges');

/**
 * What the agent changed, for review and rollback.
 *
 * Review: each file the agent edits has a baseline, its content before the
 * first agent edit since the user last kept or undid it. The difference
 * between the baseline and the file now is what waits for review. Keeping a
 * hunk moves it into the baseline; undoing it puts the baseline lines back.
 *
 * Checkpoints: every snapshot is also remembered with the message (turn) it
 * belongs to, so the files can be put back as they were before any message.
 *
 * The host reports files changed by pi's edit and write tools and, through
 * workspace snapshots, by shell commands. Checkpoints are saved per session
 * under the profile's global storage, so a reopened session can still be
 * restored; reviews last until the window closes.
 */
export interface IHydraAgentChanges {
	readonly _serviceBrand: undefined;

	/** A file's review changed (undefined: possibly all of them). */
	readonly onDidChange: Event<URI | undefined>;

	/** pi is about to change `uri`, which holds `before` now (null: it does not exist). */
	record(sessionId: string, turn: number, uri: URI, before: string | null): void;

	/** Files with agent changes waiting for review, in the order they were first changed. */
	readonly files: readonly URI[];
	/** The baseline of a file under review; undefined when it is not under review. */
	baseline(uri: URI): string | null | undefined;
	/** Lines added and removed since the baseline. */
	stats(uri: URI): Promise<{ added: number; removed: number }>;

	keep(uri: URI): void;
	undo(uri: URI): Promise<void>;
	keepAll(): void;
	undoAll(): Promise<void>;
	/** Make `text` the file's new baseline (after keeping some of its hunks). */
	setBaseline(uri: URI, text: string | null): void;
	/** Look at the file again; its review ends once it matches the baseline. */
	refresh(uri: URI): Promise<void>;

	/** Whether any file was changed during or after message `turn` of `sessionId`. */
	hasCheckpoint(sessionId: string, turn: number): boolean;
	/** Put every file the agent changed back as it was before message `turn`. Returns how many files. */
	restore(sessionId: string, turn: number): Promise<number>;
	/** Read a session's saved checkpoints (when it is opened again). */
	load(sessionId: string): Promise<void>;
}

interface Snapshot {
	readonly sessionId: string;
	readonly turn: number;
	readonly uri: URI;
	readonly before: string | null;
}

/** Lines of `text`, without line terminators; null (no file) has none. */
export function linesOf(text: string | null): string[] {
	return text === null ? [] : text.split(/\r?\n/);
}

export function diffLines(original: string[], modified: string[]): readonly DetailedLineRangeMapping[] {
	return linesDiffComputers.getDefault().computeDiff(original, modified, { ignoreTrimWhitespace: false, maxComputationTimeMs: 500, computeMoves: false }).changes;
}

/** A session's checkpoints as saved on disk. */
interface SavedCheckpoints {
	readonly version: 1;
	readonly snapshots: { turn: number; uri: string; before: string | null }[];
}

/** Checkpoint files untouched for this long are deleted. */
const CHECKPOINT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function sameText(a: string | null, b: string | null): boolean {
	return a === b || (a !== null && b !== null && a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n'));
}

export class HydraAgentChanges extends Disposable implements IHydraAgentChanges {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<URI | undefined>());
	readonly onDidChange = this._onDidChange.event;

	private readonly baselines = new ResourceMap<string | null>();
	private readonly history: Snapshot[] = [];
	/** Sessions whose checkpoints were read from disk, or are new here. */
	private readonly loaded = new Set<string>();
	private readonly dirtySessions = new Set<string>();
	private readonly saveScheduler = this._register(new RunOnceScheduler(() => this.save(), 500));
	private readonly storageDir: URI;
	private pruned = false;

	constructor(
		@IFileService private readonly fileService: IFileService,
		@ITextFileService private readonly textFileService: ITextFileService,
		@IUserDataProfilesService profiles: IUserDataProfilesService,
	) {
		super();
		this.storageDir = joinPath(profiles.defaultProfile.globalStorageHome, 'hydra-checkpoints');
		// Saves, the agent's next edit, edits from elsewhere: the review shows the file as it is.
		this._register(this.fileService.onDidFilesChange(e => {
			for (const uri of this.baselines.keys()) {
				if (e.contains(uri)) {
					this._onDidChange.fire(uri);
				}
			}
		}));
		this._register(this.textFileService.files.onDidChangeDirty(model => {
			if (this.baselines.has(model.resource)) {
				this._onDidChange.fire(model.resource);
			}
		}));
	}

	record(sessionId: string, turn: number, uri: URI, before: string | null): void {
		// Restore needs only the first snapshot of each file per message.
		if (!this.history.some(s => s.sessionId === sessionId && s.turn === turn && s.uri.toString() === uri.toString())) {
			this.history.push({ sessionId, turn, uri, before });
			this.loaded.add(sessionId);
			this.dirtySessions.add(sessionId);
			this.saveScheduler.schedule();
		}
		if (!this.baselines.has(uri)) {
			this.baselines.set(uri, before);
			this._onDidChange.fire(uri);
		}
	}

	get files(): readonly URI[] {
		return [...this.baselines.keys()];
	}

	baseline(uri: URI): string | null | undefined {
		return this.baselines.has(uri) ? this.baselines.get(uri) : undefined;
	}

	async stats(uri: URI): Promise<{ added: number; removed: number }> {
		const baseline = this.baseline(uri);
		if (baseline === undefined) {
			return { added: 0, removed: 0 };
		}
		const current = await this.read(uri);
		let added = 0, removed = 0;
		for (const change of diffLines(linesOf(baseline), linesOf(current))) {
			added += change.modified.length;
			removed += change.original.length;
		}
		return { added, removed };
	}

	keep(uri: URI): void {
		if (this.baselines.delete(uri)) {
			this._onDidChange.fire(uri);
		}
	}

	async undo(uri: URI): Promise<void> {
		const baseline = this.baseline(uri);
		if (baseline === undefined) {
			return;
		}
		await this.write(uri, baseline);
		this.keep(uri);
	}

	keepAll(): void {
		this.baselines.clear();
		this._onDidChange.fire(undefined);
	}

	async undoAll(): Promise<void> {
		for (const uri of this.files) {
			await this.undo(uri);
		}
	}

	setBaseline(uri: URI, text: string | null): void {
		if (this.baselines.has(uri)) {
			this.baselines.set(uri, text);
			void this.refresh(uri);
		}
	}

	async refresh(uri: URI): Promise<void> {
		const baseline = this.baseline(uri);
		if (baseline !== undefined && sameText(baseline, await this.read(uri))) {
			this.baselines.delete(uri);
		}
		this._onDidChange.fire(uri);
	}

	hasCheckpoint(sessionId: string, turn: number): boolean {
		return this.history.some(s => s.sessionId === sessionId && s.turn >= turn);
	}

	async restore(sessionId: string, turn: number): Promise<number> {
		// The first snapshot of each file at or after `turn` is how it was before that message.
		const earliest = new ResourceMap<string | null>();
		for (const s of this.history) {
			if (s.sessionId === sessionId && s.turn >= turn && !earliest.has(s.uri)) {
				earliest.set(s.uri, s.before);
			}
		}
		for (const [uri, before] of earliest) {
			await this.write(uri, before);
			await this.refresh(uri);
		}
		return earliest.size;
	}

	async load(sessionId: string): Promise<void> {
		if (this.loaded.has(sessionId)) {
			return;
		}
		this.loaded.add(sessionId);
		let saved: SavedCheckpoints;
		try {
			saved = JSON.parse((await this.fileService.readFile(this.checkpointFile(sessionId))).value.toString());
		} catch {
			return; // none saved
		}
		if (saved?.version !== 1 || !Array.isArray(saved.snapshots)) {
			return;
		}
		// Saved snapshots come first: they are older than anything recorded since.
		const restored: Snapshot[] = saved.snapshots.map(s => ({ sessionId, turn: s.turn, uri: URI.parse(s.uri), before: s.before }));
		this.history.unshift(...restored);
		this._onDidChange.fire(undefined);
	}

	override dispose(): void {
		if (this.saveScheduler.isScheduled()) {
			this.saveScheduler.cancel();
			void this.save();
		}
		super.dispose();
	}

	private checkpointFile(sessionId: string): URI {
		return joinPath(this.storageDir, `${sessionId.replace(/[^\w.-]/g, '_')}.json`);
	}

	private async save(): Promise<void> {
		const sessions = [...this.dirtySessions];
		this.dirtySessions.clear();
		for (const sessionId of sessions) {
			const data: SavedCheckpoints = {
				version: 1,
				snapshots: this.history.filter(s => s.sessionId === sessionId).map(s => ({ turn: s.turn, uri: s.uri.toString(), before: s.before })),
			};
			try {
				await this.fileService.writeFile(this.checkpointFile(sessionId), VSBuffer.fromString(JSON.stringify(data)));
			} catch {
				// Checkpoints still work in this window; only a restart loses them.
			}
		}
		if (!this.pruned) {
			this.pruned = true;
			void this.pruneOld();
		}
	}

	/** Deletes checkpoint files of sessions nobody has touched in a month. */
	private async pruneOld(): Promise<void> {
		try {
			const dir = await this.fileService.resolve(this.storageDir, { resolveMetadata: true });
			const cutoff = Date.now() - CHECKPOINT_MAX_AGE_MS;
			for (const child of dir.children ?? []) {
				if (!child.isDirectory && child.name.endsWith('.json') && child.mtime < cutoff) {
					await this.fileService.del(child.resource).catch(() => undefined);
				}
			}
		} catch {
			// nothing saved yet
		}
	}

	/**
	 * The file as the user sees it: unsaved edits if there are any, else the
	 * disk. (An open, saved model can lag behind the agent's write.)
	 */
	private async read(uri: URI): Promise<string | null> {
		const file = this.textFileService.files.get(uri);
		if (file?.isDirty() && file.textEditorModel) {
			return file.textEditorModel.getValue();
		}
		try {
			return (await this.textFileService.read(uri)).value;
		} catch {
			return null;
		}
	}

	/** Puts `content` in the file (null: deletes it). An open file is edited as one undoable step and saved. */
	private async write(uri: URI, content: string | null): Promise<void> {
		if (content === null) {
			if (await this.fileService.exists(uri)) {
				await this.fileService.del(uri, { useTrash: true }).catch(() => this.fileService.del(uri));
			}
			return;
		}
		const file = this.textFileService.files.get(uri);
		if (file && !file.isDirty()) {
			// The agent may have written the file moments ago; catch the model up with disk so the save does not conflict.
			await this.textFileService.files.resolve(uri, { reload: { async: false } });
		}
		const model = file?.textEditorModel;
		if (model && !model.isDisposed()) {
			model.pushStackElement();
			model.pushEditOperations([], [{ range: model.getFullModelRange(), text: content }], () => null);
			model.pushStackElement();
			await this.textFileService.save(uri);
		} else {
			await this.textFileService.write(uri, content);
		}
	}
}

registerSingleton(IHydraAgentChanges, HydraAgentChanges, InstantiationType.Delayed);
