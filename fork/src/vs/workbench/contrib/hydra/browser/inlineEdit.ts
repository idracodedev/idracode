/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/inlineEdit.css';
import { $, addDisposableListener, append, EventType, getActiveElement } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ICodeEditor, IViewZone } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IModelDeltaDecoration, ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ZoneWidget } from '../../../../editor/contrib/zoneWidget/browser/zoneWidget.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, ContextKeyValue, IContext, IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IPiHostService, ModelRef } from '../../../../platform/hydra/common/piHost.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { displayPath } from './editorContext.js';
import { HydraCommands, HydraSettings } from './hydra.js';
import { parseModelSetting } from './modelSetting.js';

const CONTEXT_VISIBLE = new RawContextKey<boolean>('hydra.inlineEditVisible', false, localize('hydra.inlineEditVisible', "Whether the inline edit prompt is open"));
const CONTEXT_REVIEWING = new RawContextKey<boolean>('hydra.inlineEditReviewing', false, localize('hydra.inlineEditReviewing', "Whether an inline edit waits to be accepted or rejected"));

/** Lines of code around the selection the model sees, each side. */
const CONTEXT_LINES = 60;

const SYSTEM_PROMPT = [
	'You are an inline code editor. The user selected code in a file and wrote an instruction.',
	'Rewrite only the code between <selection> and </selection> so it follows the instruction.',
	'When the selection is empty, write the new code to insert at that spot.',
	'Answer with the replacement code only: no explanation, no markdown fences, no <selection> tags.',
	'Keep the indentation and style of the surrounding code. <prefix> and <suffix> are context; never repeat them.',
].join('\n');

type State = 'prompt' | 'running' | 'review';

interface Edit {
	/** What the edited lines held before the first edit, for Reject. */
	readonly original: string[];
	/** Tracks the edited lines while the user keeps typing elsewhere. */
	readonly range: IEditorDecorationsCollection;
	/** Code put in for an empty selection on a non-empty line goes below that line. */
	readonly insertBelow: boolean;
}

/** The prompt above the selection: instruction box, then model, progress and accept/reject. */
class InlineEditWidget extends ZoneWidget {

	input!: HTMLTextAreaElement;
	private status!: HTMLElement;
	private actions!: HTMLElement;
	accept!: HTMLButtonElement;
	reject!: HTMLButtonElement;

	constructor(editor: ICodeEditor) {
		super(editor, { showFrame: false, showArrow: false, isResizeable: false, keepEditorSelection: true, className: 'hydra-inline-edit' });
		this.create();
	}

	protected override _fillContainer(container: HTMLElement): void {
		const box = append(container, $('.hydra-inline-edit-box'));
		this.input = append(box, $('textarea.hydra-inline-edit-input', {
			rows: '1',
			placeholder: localize('hydra.inlineEdit.placeholder', "Edit the selection: describe the change"),
			'aria-label': localize('hydra.inlineEdit.aria', "Instruction for the inline edit"),
		})) as HTMLTextAreaElement;
		const footer = append(box, $('.hydra-inline-edit-footer'));
		this.status = append(footer, $('span.hydra-inline-edit-status'));
		this.actions = append(footer, $('span.hydra-inline-edit-actions'));
		this.accept = append(this.actions, $('button.hydra-inline-edit-accept', { type: 'button' })) as HTMLButtonElement;
		this.accept.textContent = localize('hydra.inlineEdit.accept', "Accept ⌘⏎");
		this.reject = append(this.actions, $('button.hydra-inline-edit-reject', { type: 'button' })) as HTMLButtonElement;
		this.reject.textContent = localize('hydra.inlineEdit.reject', "Reject ⌘⌫");
		this._disposables.add(addDisposableListener(this.input, EventType.INPUT, () => this.fit()));
	}

	setState(state: State, status: string): void {
		this.status.textContent = status;
		this.actions.hidden = state !== 'review';
		this.input.readOnly = state === 'running';
		this.domNode.classList.toggle('running', state === 'running');
		this.input.placeholder = state === 'review'
			? localize('hydra.inlineEdit.followUp', "Ask for another change, or accept")
			: localize('hydra.inlineEdit.placeholder', "Edit the selection: describe the change");
		this.fit();
	}

	/** Grows the zone with the instruction, up to a few lines. */
	fit(): void {
		this.input.style.height = 'auto';
		this.input.style.height = `${Math.min(this.input.scrollHeight, 120)}px`;
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);
		const box = this.container?.firstElementChild as HTMLElement | null;
		const height = (box?.offsetHeight || 2 * lineHeight) + 6;
		if (this.position) {
			this._relayout(height / lineHeight);
		}
	}

	open(lineAbove: number): void {
		super.show({ lineNumber: lineAbove, column: 1 }, 3);
		this.fit();
	}
}

/** Cmd+K in the editor: rewrite the selection (or write code at the cursor) from an instruction. */
export class InlineEditController extends Disposable implements IEditorContribution {

	static readonly ID = 'hydra.inlineEdit';

	static get(editor: ICodeEditor): InlineEditController | null {
		return editor.getContribution<InlineEditController>(InlineEditController.ID);
	}

	private widget: InlineEditWidget | undefined;
	private readonly session = this._register(new DisposableStore());
	private readonly reviewDecorations: IEditorDecorationsCollection;
	private readonly removedZones: string[] = [];
	private edit: Edit | undefined;
	private state: State = 'prompt';
	private requestId: string | undefined;
	private readonly visible: IContextKey<boolean>;
	private readonly reviewing: IContextKey<boolean>;

	constructor(
		private readonly editor: ICodeEditor,
		@IContextKeyService private readonly contextKeyService: IContextKeyService,
		@IPiHostService private readonly piHost: IPiHostService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IKeybindingService private readonly keybindingService: IKeybindingService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
		this.visible = CONTEXT_VISIBLE.bindTo(contextKeyService);
		this.reviewing = CONTEXT_REVIEWING.bindTo(contextKeyService);
		this.reviewDecorations = editor.createDecorationsCollection();
		this._register(editor.onDidChangeModel(() => this.close()));
		this._register(toDisposable(() => this.close()));
	}

	/** Opens the prompt above the selection, or focuses it when it is already open. */
	start(): void {
		const model = this.editor.getModel();
		const selection = this.editor.getSelection();
		if (!model || !selection) {
			return;
		}
		if (this.widget) {
			this.widget.input.focus();
			return;
		}
		const startLine = selection.startLineNumber;
		let endLine = selection.endLineNumber;
		if (!selection.isEmpty() && selection.endColumn === 1 && endLine > startLine) {
			endLine--;
		}
		const insertBelow = selection.isEmpty() && model.getLineContent(startLine).trim() !== '';
		const range = new Range(startLine, 1, endLine, model.getLineMaxColumn(endLine));
		const tracked = this.editor.createDecorationsCollection([{ range, options: { description: 'hydra-inline-edit-range', stickiness: TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges } }]);
		this.session.add(toDisposable(() => tracked.clear()));
		this.edit = { original: model.getValueInRange(range).split(/\r?\n/), range: tracked, insertBelow };

		const widget = this.widget = new InlineEditWidget(this.editor);
		this.session.add(toDisposable(() => widget.dispose()));
		this.session.add(addDisposableListener(widget.input, EventType.KEY_DOWN, e => this.onKeyDown(e)));
		this.session.add(addDisposableListener(widget.accept, EventType.CLICK, () => this.acceptEdit()));
		this.session.add(addDisposableListener(widget.reject, EventType.CLICK, () => this.rejectEdit()));
		widget.open(insertBelow ? startLine : startLine - 1);
		this.setState('prompt');
		this.visible.set(true);
		widget.input.focus();
	}

	private onKeyDown(e: KeyboardEvent): void {
		const event = new StandardKeyboardEvent(e);
		if (this.forwardChord(event)) {
			return;
		}
		const cmd = event.metaKey || event.ctrlKey;
		if (event.keyCode === KeyCode.Enter && cmd && this.state === 'review') {
			event.preventDefault();
			this.acceptEdit();
		} else if (event.keyCode === KeyCode.Enter && !event.shiftKey) {
			event.preventDefault();
			void this.run();
		} else if (event.keyCode === KeyCode.Backspace && cmd && this.state === 'review') {
			event.preventDefault();
			this.rejectEdit();
		} else if (event.keyCode === KeyCode.Escape) {
			event.preventDefault();
			if (this.state === 'running') {
				this.cancelRequest();
				this.setState(this.reviewing.get() ? 'review' : 'prompt');
			} else if (this.state === 'review') {
				this.rejectEdit();
			} else {
				this.close();
			}
		}
	}

	/**
	 * Cmd+K opens this prompt in the editor, which hides the editor's Cmd+K
	 * chords (Cmd+K Cmd+C and friends). A chord's second key, pressed with its
	 * modifier into the empty prompt, closes it and runs that chord's command.
	 */
	private forwardChord(event: StandardKeyboardEvent): boolean {
		if (this.state !== 'prompt' || this.widget?.input.value) {
			return false;
		}
		// Only chords whose second key has a modifier: a bare letter is the start of an instruction.
		if (!event.metaKey && !event.ctrlKey && !event.altKey) {
			return false;
		}
		if ([KeyCode.Meta, KeyCode.Ctrl, KeyCode.Alt, KeyCode.Shift, KeyCode.Enter, KeyCode.Escape, KeyCode.Backspace].includes(event.keyCode)) {
			return false;
		}
		const first = this.keybindingService.lookupKeybinding(HydraCommands.inlineEdit)?.getDispatchChords()[0];
		const second = this.keybindingService.resolveKeyboardEvent(event).getDispatchChords()[0];
		if (!first || !second) {
			return false;
		}
		// Judge the chord as the editor would once the prompt is gone: with its text focused.
		const editorContext = this.contextKeyService.getContext(this.editor.getDomNode());
		const focused = new Set<string>([EditorContextKeys.editorTextFocus.key, EditorContextKeys.focus.key, EditorContextKeys.textInputFocus.key]);
		const context: IContext = { getValue: <T extends ContextKeyValue = ContextKeyValue>(key: string) => focused.has(key) ? true as T : key === 'inputFocus' ? false as T : editorContext.getValue<T>(key) };
		const match = this.keybindingService.getKeybindings()
			.filter(item => item.command && item.chords.length === 2 && item.chords[0] === first && item.chords[1] === second && (!item.when || item.when.evaluate(context)))
			.at(-1);
		if (!match?.command) {
			return false;
		}
		event.preventDefault();
		event.stopPropagation();
		this.close();
		this.editor.focus();
		void this.commandService.executeCommand(match.command, match.commandArgs);
		return true;
	}

	private modelSetting(): ModelRef | undefined {
		return parseModelSetting(this.configurationService.getValue<string>(HydraSettings.inlineEditModel))
			?? parseModelSetting(this.configurationService.getValue<string>(HydraSettings.model));
	}

	private modelName(): string {
		const model = this.modelSetting();
		return model ? model.id : localize('hydra.inlineEdit.defaultModel', "pi's default model");
	}

	private async run(): Promise<void> {
		const widget = this.widget;
		const model = this.editor.getModel();
		const range = this.edit?.range.getRange(0);
		const instruction = widget?.input.value.trim();
		if (!widget || !model || !this.edit || !range || !instruction || this.state === 'running') {
			return;
		}
		const edit = this.edit;
		const current = edit.insertBelow && !this.reviewing.get() ? '' : model.getValueInRange(range);
		const requestId = this.requestId = `inline-edit-${generateUuid()}`;
		this.setState('running');
		try {
			const result = await this.piHost.call('complete', {
				requestId,
				model: this.modelSetting(),
				system: SYSTEM_PROMPT,
				prompt: this.buildPrompt(model, range, current, instruction, edit.insertBelow && !this.reviewing.get()),
				maxTokens: 8192,
				temperature: 0,
			});
			if (this.requestId !== requestId || this.edit !== edit) {
				return; // cancelled or closed meanwhile
			}
			this.requestId = undefined;
			this.applyResult(model, edit, cleanResult(result.text, current));
			widget.input.value = '';
			this.setState('review', localize('hydra.inlineEdit.done', "Edited with {0}", result.model.id));
		} catch (err) {
			if (this.requestId !== requestId) {
				return;
			}
			this.requestId = undefined;
			const message = err instanceof Error ? err.message : String(err);
			this.setState(this.reviewing.get() ? 'review' : 'prompt', message === 'Cancelled' ? undefined : message);
		}
	}

	private buildPrompt(model: ITextModel, range: Range, selection: string, instruction: string, insertBelow: boolean): string {
		const lastPrefix = insertBelow ? range.endLineNumber : range.startLineNumber - 1;
		const firstSuffix = range.endLineNumber + 1;
		const lineCount = model.getLineCount();
		const lines = (from: number, to: number) => from > to ? '' : model.getValueInRange(new Range(from, 1, to, model.getLineMaxColumn(to)));
		const prefix = lines(Math.max(1, lastPrefix - CONTEXT_LINES + 1), lastPrefix);
		const suffix = lines(firstSuffix, Math.min(lineCount, firstSuffix + CONTEXT_LINES - 1));
		return [
			`File: ${displayPath(this.workspace, model.uri)} (${model.getLanguageId()})`,
			`<prefix>\n${prefix}\n</prefix>`,
			`<selection>\n${selection}\n</selection>`,
			`<suffix>\n${suffix}\n</suffix>`,
			`<instruction>\n${instruction}\n</instruction>`,
		].join('\n');
	}

	/** Puts the result in the file as one undo step and marks what changed. */
	private applyResult(model: ITextModel, edit: Edit, text: string): void {
		const range = edit.range.getRange(0);
		if (!range) {
			return;
		}
		const firstEdit = !this.reviewing.get();
		let target: Range;
		let replacement: string;
		if (firstEdit && edit.insertBelow) {
			target = new Range(range.endLineNumber, model.getLineMaxColumn(range.endLineNumber), range.endLineNumber, model.getLineMaxColumn(range.endLineNumber));
			replacement = model.getEOL() + text;
		} else {
			target = range;
			replacement = text;
		}
		this.editor.pushUndoStop();
		this.editor.executeEdits('hydra.inlineEdit', [{ range: target, text: replacement }]);
		this.editor.pushUndoStop();
		if (firstEdit && edit.insertBelow) {
			// Reject puts back the original line; the tracked range now spans it and the new code.
			const end = range.endLineNumber + text.split(/\r?\n/).length;
			edit.range.set([{ range: new Range(range.startLineNumber, 1, end, model.getLineMaxColumn(end)), options: { description: 'hydra-inline-edit-range', stickiness: TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges } }]);
		}
		this.reviewing.set(true);
		this.showDiff(model, edit);
	}

	/** Green for new and changed lines; removed lines shown in red above where they were. */
	private showDiff(model: ITextModel, edit: Edit): void {
		this.clearDiff();
		const range = edit.range.getRange(0);
		if (!range) {
			return;
		}
		const modified = model.getValueInRange(range).split(/\r?\n/);
		const diff = linesDiffComputers.getDefault().computeDiff(edit.original, modified, { ignoreTrimWhitespace: false, maxComputationTimeMs: 200, computeMoves: false });
		const offset = range.startLineNumber - 1;
		const decorations: IModelDeltaDecoration[] = [];
		const zones: IViewZone[] = [];
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);
		for (const change of diff.changes) {
			if (!change.modified.isEmpty) {
				decorations.push({
					range: new Range(offset + change.modified.startLineNumber, 1, offset + change.modified.endLineNumberExclusive - 1, 1),
					options: { description: 'hydra-inline-edit-added', isWholeLine: true, className: 'hydra-inline-edit-added', linesDecorationsClassName: 'hydra-inline-edit-added-gutter' },
				});
			}
			if (!change.original.isEmpty) {
				const removed = edit.original.slice(change.original.startLineNumber - 1, change.original.endLineNumberExclusive - 1);
				const domNode = $('.hydra-inline-edit-removed');
				const font = this.editor.getOption(EditorOption.fontInfo);
				domNode.style.fontFamily = font.fontFamily;
				domNode.style.fontSize = `${font.fontSize}px`;
				domNode.style.lineHeight = `${lineHeight}px`;
				domNode.style.tabSize = String(model.getOptions().tabSize);
				for (const line of removed) {
					append(domNode, $('div')).textContent = line || ' ';
				}
				zones.push({ afterLineNumber: offset + change.modified.startLineNumber - 1, heightInLines: removed.length, domNode });
			}
		}
		this.reviewDecorations.set(decorations);
		this.editor.changeViewZones(accessor => {
			for (const zone of zones) {
				this.removedZones.push(accessor.addZone(zone));
			}
		});
	}

	private clearDiff(): void {
		this.reviewDecorations.clear();
		if (this.removedZones.length > 0) {
			this.editor.changeViewZones(accessor => {
				for (const id of this.removedZones.splice(0)) {
					accessor.removeZone(id);
				}
			});
		}
	}

	acceptEdit(): void {
		if (this.reviewing.get()) {
			this.close();
			this.editor.focus();
		}
	}

	/** Puts the original code back, as a step of its own so it can be undone. */
	rejectEdit(): void {
		const range = this.edit?.range.getRange(0);
		if (this.edit && range && this.reviewing.get()) {
			this.editor.pushUndoStop();
			this.editor.executeEdits('hydra.inlineEdit', [{ range, text: this.edit.original.join(this.editor.getModel()?.getEOL() ?? '\n') }]);
			this.editor.pushUndoStop();
		}
		this.close();
		this.editor.focus();
	}

	private cancelRequest(): void {
		if (this.requestId) {
			void this.piHost.call('cancelComplete', { requestId: this.requestId }).catch(() => undefined);
			this.requestId = undefined;
		}
	}

	private setState(state: State, status?: string): void {
		this.state = state;
		if (!status) {
			status = state === 'running'
				? localize('hydra.inlineEdit.running', "Editing with {0}…   esc cancel", this.modelName())
				: state === 'review'
					? localize('hydra.inlineEdit.review', "⌘⏎ accept   ⌘⌫ reject   ⏎ follow-up")
					: localize('hydra.inlineEdit.hint', "{0}   ⏎ edit   esc close", this.modelName());
		}
		this.widget?.setState(state, status);
	}

	close(): void {
		const hadFocus = this.widget?.hasFocus() || this.widget?.domNode.contains(getActiveElement());
		this.cancelRequest();
		this.clearDiff();
		this.session.clear();
		this.widget = undefined;
		this.edit = undefined;
		this.state = 'prompt';
		this.visible.set(false);
		this.reviewing.set(false);
		if (hadFocus) {
			this.editor.focus();
		}
	}
}

/** The model's answer as plain code: no fences, no echoed tags, line ending like the selection. */
export function cleanResult(text: string, original: string): string {
	let code = text.replace(/\r\n?/g, '\n');
	const fenced = code.match(/^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/);
	if (fenced) {
		code = fenced[2];
	}
	code = code.replace(/^\s*<selection>\n?/, '').replace(/\n?<\/selection>\s*$/, '');
	if (!original.endsWith('\n')) {
		code = code.replace(/\n+$/, '');
	}
	return code;
}

registerEditorContribution(InlineEditController.ID, InlineEditController, EditorContributionInstantiation.Lazy);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.inlineEdit,
			title: localize2('hydra.inlineEdit', "Edit Selection with Agent"),
			category: localize2('hydra.category', "Hydra"),
			f1: true,
			precondition: ContextKeyExpr.and(EditorContextKeys.writable),
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.KeyK,
				when: ContextKeyExpr.and(EditorContextKeys.editorTextFocus, EditorContextKeys.writable),
				// Above the editor's own Cmd+K chords, which the prompt forwards (see forwardChord).
				weight: KeybindingWeight.ExternalExtension + 10,
			},
		});
	}
	run(accessor: ServicesAccessor): void {
		const codeEditorService = accessor.get(ICodeEditorService);
		const editor = codeEditorService.getFocusedCodeEditor() ?? codeEditorService.getActiveCodeEditor();
		if (editor) {
			InlineEditController.get(editor)?.start();
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.inlineEditAccept,
			title: localize2('hydra.inlineEditAccept', "Accept Inline Edit"),
			precondition: CONTEXT_REVIEWING,
			keybinding: { primary: KeyMod.CtrlCmd | KeyCode.Enter, when: ContextKeyExpr.and(CONTEXT_REVIEWING, EditorContextKeys.focus), weight: KeybindingWeight.EditorContrib + 10 },
		});
	}
	run(accessor: ServicesAccessor): void {
		const editor = accessor.get(ICodeEditorService).getFocusedCodeEditor();
		if (editor) {
			InlineEditController.get(editor)?.acceptEdit();
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.inlineEditReject,
			title: localize2('hydra.inlineEditReject', "Reject Inline Edit"),
			precondition: CONTEXT_REVIEWING,
			keybinding: { primary: KeyMod.CtrlCmd | KeyCode.Backspace, when: ContextKeyExpr.and(CONTEXT_REVIEWING, EditorContextKeys.focus), weight: KeybindingWeight.EditorContrib + 10 },
		});
	}
	run(accessor: ServicesAccessor): void {
		const editor = accessor.get(ICodeEditorService).getFocusedCodeEditor();
		if (editor) {
			InlineEditController.get(editor)?.rejectEdit();
		}
	}
});
