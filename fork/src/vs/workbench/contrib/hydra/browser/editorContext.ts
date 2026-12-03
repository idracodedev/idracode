/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, onDidRegisterWindow } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor, isCodeEditor, isDiffEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../editor/common/core/range.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { CodeReference, EditorContext } from '../../../../platform/hydra/common/piHost.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorResourceAccessor, EditorsOrder } from '../../../common/editor.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';

/** Selections longer than this go to the model cut short. */
const MAX_SELECTION_CHARS = 12_000;
/** A typed `@file:1-900` is read only up to this many lines. */
const MAX_REFERENCE_LINES = 600;

/** Workspace-relative path when `uri` is inside a workspace folder, else the absolute path. */
export function displayPath(workspace: IWorkspaceContextService, uri: URI): string {
	const folder = workspace.getWorkspaceFolder(uri);
	const rel = folder ? relativePath(folder.uri, uri) : undefined;
	return rel || (uri.scheme === 'file' ? uri.fsPath : uri.toString());
}

/** The editor the user last worked in, even while focus is in the agent view. */
export function activeCodeEditor(editorService: IEditorService): ICodeEditor | undefined {
	const control = editorService.activeTextEditorControl;
	if (isCodeEditor(control)) {
		return control;
	}
	if (isDiffEditor(control)) {
		return control.getModifiedEditor();
	}
	return undefined;
}

/**
 * Remembers the last code copied from an editor, so pasting it into the agent
 * input can become `@path:lines` even after the selection moved on. Copies
 * are seen at the document, before the editor puts the text on the clipboard.
 */
export class CopiedCodeTracker extends Disposable {

	private last: { text: string; ref: CodeReference } | undefined;

	constructor(
		private readonly codeEditorService: ICodeEditorService,
		private readonly workspace: IWorkspaceContextService,
	) {
		super();
		this._register(Event.runAndSubscribe(onDidRegisterWindow, ({ window, disposables }) => {
			disposables.add(addDisposableListener(window.document, 'copy', () => this.onCopy(), true));
		}, { window: mainWindow, disposables: this._store }));
	}

	private onCopy(): void {
		const editor = this.codeEditorService.getFocusedCodeEditor();
		const selections = editor?.getSelections();
		this.last = editor && selections?.length === 1 ? copiedFrom(editor, selections[0], this.workspace) : undefined;
	}

	/** The code `pasted` came from, when it is worth a reference rather than plain text. */
	find(pasted: string): CodeReference | undefined {
		const wanted = normalize(pasted);
		if (this.last && normalize(this.last.text) === wanted) {
			return this.last.ref;
		}
		// Copied before this tracker existed, or from somewhere it missed: try the current selections.
		const editors = [this.codeEditorService.getFocusedCodeEditor(), this.codeEditorService.getActiveCodeEditor(), ...this.codeEditorService.listCodeEditors()];
		for (const editor of editors) {
			for (const selection of editor?.getSelections() ?? []) {
				const found = editor && copiedFrom(editor, selection, this.workspace);
				if (found && normalize(found.text) === wanted) {
					return found.ref;
				}
			}
		}
		return undefined;
	}
}

/**
 * What copying `selection` puts on the clipboard, and the whole lines it
 * covers as a reference. A word or a short piece of one line stays text.
 */
function copiedFrom(editor: ICodeEditor, selection: Selection, workspace: IWorkspaceContextService): { text: string; ref: CodeReference } | undefined {
	const model = editor.getModel();
	if (!model) {
		return undefined;
	}
	const startLine = selection.startLineNumber;
	let endLine = selection.endLineNumber;
	let text: string;
	if (selection.isEmpty()) {
		// Copying with nothing selected copies the whole line.
		text = model.getLineContent(startLine) + model.getEOL();
	} else {
		text = model.getValueInRange(selection);
		// A selection ending at column 1 of the next line covers no text there.
		if (selection.endColumn === 1 && endLine > startLine) {
			endLine--;
		}
	}
	const trimmed = text.trim();
	if (!trimmed) {
		return undefined;
	}
	if (startLine === endLine && trimmed !== model.getLineContent(startLine).trim() && trimmed.length < 40) {
		return undefined; // part of one line: keep it as text
	}
	// The reference holds the whole lines, so the code matches its label.
	const lines = model.getValueInRange(new Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)));
	return {
		text,
		ref: { path: displayPath(workspace, model.uri), startLine, endLine, language: model.getLanguageId(), text: lines },
	};
}

/** What is open and selected in the editor, for the agent. */
export function currentEditorContext(editorService: IEditorService, workspace: IWorkspaceContextService): EditorContext | undefined {
	const editor = activeCodeEditor(editorService);
	const model = editor?.getModel();
	if (!editor || !model) {
		return undefined;
	}
	const position = editor.getPosition();
	const selection = editor.getSelection();
	const visible = editor.getVisibleRanges();
	const context: EditorContext = {
		file: displayPath(workspace, model.uri),
		language: model.getLanguageId(),
		cursorLine: position?.lineNumber ?? 1,
	};
	if (visible.length > 0) {
		context.visible = { startLine: visible[0].startLineNumber, endLine: visible[visible.length - 1].endLineNumber };
	}
	if (selection && !selection.isEmpty()) {
		let text = model.getValueInRange(selection);
		if (text.length > MAX_SELECTION_CHARS) {
			text = text.slice(0, MAX_SELECTION_CHARS) + '\n… (selection cut short)';
		}
		context.selection = { startLine: selection.startLineNumber, endLine: selection.endLineNumber, text };
	}
	const others: string[] = [];
	for (const { editor: input } of editorService.getEditors(EditorsOrder.MOST_RECENTLY_ACTIVE)) {
		const uri = EditorResourceAccessor.getCanonicalUri(input);
		if (uri && uri.toString() !== model.uri.toString() && (uri.scheme === 'file' || uri.scheme === 'vscode-remote')) {
			const path = displayPath(workspace, uri);
			if (!others.includes(path)) {
				others.push(path);
			}
		}
		if (others.length >= 10) {
			break;
		}
	}
	if (others.length > 0) {
		context.openFiles = others;
	}
	return context;
}

const REFERENCE = /(?:^|\s)@([^\s@:]+):(\d+)(?:-(\d+))?(?=$|[\s,.;:!?)])/g;

/** The `@path:start-end` labels in `text`, in order. */
export function referencesIn(text: string): { label: string; path: string; startLine: number; endLine: number }[] {
	const refs = [];
	for (const m of text.matchAll(REFERENCE)) {
		const startLine = Number(m[2]);
		const endLine = m[3] ? Number(m[3]) : startLine;
		if (startLine >= 1 && endLine >= startLine) {
			refs.push({ label: `@${m[1]}:${m[2]}${m[3] ? `-${m[3]}` : ''}`, path: m[1], startLine, endLine });
		}
	}
	return refs;
}

export function referenceLabel(ref: Pick<CodeReference, 'path' | 'startLine' | 'endLine'>): string {
	return ref.startLine === ref.endLine ? `@${ref.path}:${ref.startLine}` : `@${ref.path}:${ref.startLine}-${ref.endLine}`;
}

/**
 * The code each `@path:lines` in `text` points at. Pasted references keep the
 * code as it was copied; ones the user typed are read from the open editor or
 * from disk now. Paths that don't resolve are left for the agent to read.
 */
export async function resolveReferences(
	text: string,
	pasted: ReadonlyMap<string, CodeReference>,
	workspace: IWorkspaceContextService,
	fileService: IFileService,
	openModel: (uri: URI) => ITextModel | undefined,
): Promise<CodeReference[]> {
	const out: CodeReference[] = [];
	const seen = new Set<string>();
	for (const ref of referencesIn(text)) {
		if (seen.has(ref.label)) {
			continue;
		}
		seen.add(ref.label);
		const known = pasted.get(ref.label);
		if (known) {
			out.push(known);
			continue;
		}
		const uri = resolvePath(workspace, ref.path);
		if (!uri) {
			continue;
		}
		const endLine = Math.min(ref.endLine, ref.startLine + MAX_REFERENCE_LINES - 1);
		const model = openModel(uri);
		let lines: string[] | undefined;
		if (model) {
			lines = model.getLinesContent();
		} else {
			try {
				lines = (await fileService.readFile(uri, { limits: { size: 5_000_000 } })).value.toString().split(/\r?\n/);
			} catch {
				continue;
			}
		}
		if (ref.startLine > lines.length) {
			continue;
		}
		out.push({ path: ref.path, startLine: ref.startLine, endLine: Math.min(endLine, lines.length), text: lines.slice(ref.startLine - 1, endLine).join('\n') });
	}
	return out;
}

function resolvePath(workspace: IWorkspaceContextService, path: string): URI | undefined {
	if (path.startsWith('/')) {
		return URI.file(path);
	}
	const folder = workspace.getWorkspace().folders[0];
	return folder ? URI.joinPath(folder.uri, path) : undefined;
}

/** Line endings and trailing whitespace don't matter when matching a paste to a copy. */
function normalize(text: string): string {
	return text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trim();
}
