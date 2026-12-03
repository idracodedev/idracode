/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/agentChanges.css';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { DetailedLineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../editor/common/editorCommon.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IModelDeltaDecoration, ITextModel } from '../../../../editor/common/model.js';
import { localize } from '../../../../nls.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { diffLines, IHydraAgentChanges, linesOf } from './agentChanges.js';

interface Hunk {
	readonly change: DetailedLineRangeMapping;
	readonly toolbar: HTMLElement;
}

/**
 * Shows what the agent changed in a file under review, like a diff in the
 * editor itself: added lines in green, removed lines in red above where they
 * were, and Keep/Undo for each hunk and for the whole file.
 */
class AgentChangesController extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.hydraAgentChanges';

	private readonly decorations: IEditorDecorationsCollection;
	private zones: string[] = [];
	private hunks: Hunk[] = [];
	private readonly modelListener = this._register(new DisposableStore());
	private readonly renderStore = this._register(new DisposableStore());
	private readonly scheduler = this._register(new RunOnceScheduler(() => this.render(), 150));
	private readonly overlay: IOverlayWidget;
	private readonly overlayNode: HTMLElement;
	private overlayAdded = false;

	constructor(
		private readonly editor: ICodeEditor,
		@IHydraAgentChanges private readonly changes: IHydraAgentChanges,
		@ITextFileService private readonly textFileService: ITextFileService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();
		this.decorations = editor.createDecorationsCollection();
		this.overlayNode = $('.hydra-agent-changes-overlay');
		this.overlay = {
			getId: () => 'hydra.agentChanges.overlay',
			getDomNode: () => this.overlayNode,
			getPosition: () => null,
		};
		this._register(editor.onDidChangeModel(() => this.watchModel()));
		this._register(editor.onDidScrollChange(() => this.layoutToolbars()));
		this._register(editor.onDidLayoutChange(() => this.layoutToolbars()));
		this._register(changes.onDidChange(uri => {
			const model = editor.getModel();
			if (model && (!uri || isEqual(uri, model.uri))) {
				this.scheduler.schedule(0);
			}
		}));
		this.watchModel();
	}

	private watchModel(): void {
		this.modelListener.clear();
		const model = this.editor.getModel();
		if (model) {
			this.modelListener.add(model.onDidChangeContent(() => this.scheduler.schedule()));
		}
		this.scheduler.schedule(0);
	}

	private clear(): void {
		this.decorations.clear();
		this.renderStore.clear();
		this.hunks = [];
		if (this.zones.length > 0) {
			this.editor.changeViewZones(accessor => {
				for (const id of this.zones.splice(0)) {
					accessor.removeZone(id);
				}
			});
		}
		clearNode(this.overlayNode);
		if (this.overlayAdded) {
			this.editor.removeOverlayWidget(this.overlay);
			this.overlayAdded = false;
		}
	}

	private render(): void {
		this.clear();
		const model = this.editor.getModel();
		const baseline = model ? this.changes.baseline(model.uri) : undefined;
		if (!model || baseline === undefined) {
			return;
		}
		const original = linesOf(baseline);
		const diff = diffLines(original, model.getLinesContent());
		if (diff.length === 0) {
			return;
		}

		const decorations: IModelDeltaDecoration[] = [];
		const zones: IViewZone[] = [];
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);
		const font = this.editor.getOption(EditorOption.fontInfo);
		for (const change of diff) {
			if (!change.modified.isEmpty) {
				decorations.push({
					range: new Range(change.modified.startLineNumber, 1, change.modified.endLineNumberExclusive - 1, 1),
					options: { description: 'hydra-agent-change-added', isWholeLine: true, className: 'hydra-agent-change-added', linesDecorationsClassName: 'hydra-agent-change-added-gutter' },
				});
			}
			if (!change.original.isEmpty) {
				const removed = original.slice(change.original.startLineNumber - 1, change.original.endLineNumberExclusive - 1);
				const domNode = $('.hydra-agent-change-removed');
				domNode.style.fontFamily = font.fontFamily;
				domNode.style.fontSize = `${font.fontSize}px`;
				domNode.style.lineHeight = `${lineHeight}px`;
				domNode.style.tabSize = String(model.getOptions().tabSize);
				for (const line of removed) {
					append(domNode, $('div')).textContent = line || ' ';
				}
				zones.push({ afterLineNumber: change.modified.startLineNumber - 1, heightInLines: removed.length, domNode });
			}
			this.hunks.push({ change, toolbar: this.renderHunkToolbar(model, change) });
		}
		this.renderFileBar(model, diff.length);
		this.decorations.set(decorations);
		this.editor.changeViewZones(accessor => {
			for (const zone of zones) {
				this.zones.push(accessor.addZone(zone));
			}
		});
		this.editor.addOverlayWidget(this.overlay);
		this.overlayAdded = true;
		this.layoutToolbars();
	}

	private renderHunkToolbar(model: ITextModel, change: DetailedLineRangeMapping): HTMLElement {
		const toolbar = append(this.overlayNode, $('.hydra-agent-hunk-toolbar'));
		const undo = append(toolbar, $('button.hydra-agent-hunk-undo', { type: 'button', title: localize('hydra.undoHunkTitle', "Put these lines back as they were") })) as HTMLButtonElement;
		undo.textContent = localize('hydra.undoHunk', "Undo");
		const keep = append(toolbar, $('button.hydra-agent-hunk-keep', { type: 'button', title: localize('hydra.keepHunkTitle', "Keep this change") })) as HTMLButtonElement;
		keep.textContent = localize('hydra.keepHunk', "Keep");
		this.renderStore.add(addDisposableListener(undo, EventType.CLICK, () => this.run(() => this.undoHunk(model, change))));
		this.renderStore.add(addDisposableListener(keep, EventType.CLICK, () => this.run(() => this.keepHunk(model, change))));
		return toolbar;
	}

	private renderFileBar(model: ITextModel, count: number): void {
		const bar = append(this.overlayNode, $('.hydra-agent-file-bar'));
		append(bar, $('span.hydra-agent-file-bar-label')).textContent = count === 1
			? localize('hydra.oneAgentChange', "1 agent change")
			: localize('hydra.agentChanges', "{0} agent changes", count);
		const undo = append(bar, $('button', { type: 'button' })) as HTMLButtonElement;
		undo.textContent = localize('hydra.undoFileButton', "Undo file");
		const keep = append(bar, $('button.primary', { type: 'button' })) as HTMLButtonElement;
		keep.textContent = localize('hydra.keepFileButton', "Keep file");
		this.renderStore.add(addDisposableListener(undo, EventType.CLICK, () => this.run(() => this.changes.undo(model.uri))));
		this.renderStore.add(addDisposableListener(keep, EventType.CLICK, () => this.run(async () => this.changes.keep(model.uri))));
	}

	/** Each hunk's Keep/Undo sits just below its last line, at the right. */
	private layoutToolbars(): void {
		const model = this.editor.getModel();
		if (!model || this.hunks.length === 0) {
			return;
		}
		const layout = this.editor.getLayoutInfo();
		// Stop short of the minimap and scrollbar, which sit above overlay widgets and would take the clicks.
		const right = layout.minimap.minimapWidth > 0 ? layout.minimap.minimapLeft : layout.width - layout.verticalScrollbarWidth;
		this.overlayNode.style.width = `${right}px`;
		this.overlayNode.style.height = `${layout.height}px`;
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);
		const scrollTop = this.editor.getScrollTop();
		const lineCount = model.getLineCount();
		for (const { change, toolbar } of this.hunks) {
			let y: number;
			if (!change.modified.isEmpty) {
				y = this.editor.getBottomForLineNumber(change.modified.endLineNumberExclusive - 1);
			} else {
				const after = change.modified.startLineNumber - 1;
				y = after + 1 <= lineCount
					? this.editor.getTopForLineNumber(after + 1)
					: (after > 0 ? this.editor.getBottomForLineNumber(after) : 0) + change.original.length * lineHeight;
			}
			const top = y - scrollTop;
			toolbar.style.top = `${top}px`;
			toolbar.hidden = top < 0 || top > layout.height - 2 * lineHeight;
		}
	}

	private async run(action: () => Promise<void>): Promise<void> {
		try {
			await action();
		} catch (err) {
			this.notificationService.error(err instanceof Error ? err.message : String(err));
		}
	}

	/** The hunk's new lines become part of the baseline. */
	private async keepHunk(model: ITextModel, change: DetailedLineRangeMapping): Promise<void> {
		const baseline = this.changes.baseline(model.uri);
		if (baseline === undefined) {
			return;
		}
		const lines = linesOf(baseline);
		const added = model.getLinesContent().slice(change.modified.startLineNumber - 1, change.modified.endLineNumberExclusive - 1);
		lines.splice(change.original.startLineNumber - 1, change.original.length, ...added);
		this.changes.setBaseline(model.uri, lines.join(model.getEOL()));
	}

	/** The baseline's lines go back in place of the hunk, as one undoable edit, and the file is saved. */
	private async undoHunk(model: ITextModel, change: DetailedLineRangeMapping): Promise<void> {
		const baseline = this.changes.baseline(model.uri);
		if (baseline === undefined) {
			return;
		}
		if (baseline === null && this.hunks.length === 1) {
			return this.changes.undo(model.uri); // the agent made this file; undoing all of it removes it
		}
		const eol = model.getEOL();
		const removed = linesOf(baseline).slice(change.original.startLineNumber - 1, change.original.endLineNumberExclusive - 1);
		const { startLineNumber: start, endLineNumberExclusive: end } = change.modified;
		const lineCount = model.getLineCount();
		let range: Range;
		let text: string;
		if (!change.modified.isEmpty && removed.length > 0) {
			range = new Range(start, 1, end - 1, model.getLineMaxColumn(end - 1));
			text = removed.join(eol);
		} else if (!change.modified.isEmpty) {
			// Lines the agent added: delete them with their line breaks.
			range = end <= lineCount
				? new Range(start, 1, end, 1)
				: start > 1 ? new Range(start - 1, model.getLineMaxColumn(start - 1), end - 1, model.getLineMaxColumn(end - 1)) : model.getFullModelRange();
			text = '';
		} else {
			// Lines the agent removed: put them back before line `start`.
			range = start <= lineCount ? new Range(start, 1, start, 1) : new Range(lineCount, model.getLineMaxColumn(lineCount), lineCount, model.getLineMaxColumn(lineCount));
			text = start <= lineCount ? removed.join(eol) + eol : eol + removed.join(eol);
		}
		model.pushStackElement();
		model.pushEditOperations(null, [{ range, text }], () => null);
		model.pushStackElement();
		await this.textFileService.save(model.uri);
		await this.changes.refresh(model.uri);
	}

	override dispose(): void {
		this.clear();
		super.dispose();
	}
}

registerEditorContribution(AgentChangesController.ID, AgentChangesController, EditorContributionInstantiation.AfterFirstRender);
