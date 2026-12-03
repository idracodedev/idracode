/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, getWindow } from '../../../../base/browser/dom.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/path.js';
import { CodeReference } from '../../../../platform/hydra/common/piHost.js';
import { referenceLabel, referencesIn } from './editorContext.js';

const PILL = 'hydra-pill';

/**
 * The agent's message box. Plain text, except that code references
 * (`@path:start-end`) show as pills: one token you can't edit into, gone with
 * one backspace. `value` is the message with each pill as its label.
 */
export class PromptInput extends Disposable {

	readonly element: HTMLElement;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	constructor(container: HTMLElement, options: { placeholder: string; ariaLabel: string }) {
		super();
		this.element = append(container, $('.hydra-input', {
			contenteditable: 'plaintext-only',
			role: 'textbox',
			'aria-multiline': 'true',
			'aria-label': options.ariaLabel,
			'data-placeholder': options.placeholder,
			spellcheck: 'false',
			tabindex: '0',
		}));
		this.element.classList.add('empty');
		this._register(addDisposableListener(this.element, 'input', () => this.changed()));
		this._register(addDisposableListener(this.element, 'keydown', e => this.onKeyDown(e)));
		// Pills are dropped in as nodes, not markup, so a drag or rich paste can't smuggle any in.
		this._register(addDisposableListener(this.element, 'drop', e => e.preventDefault()));
	}

	get value(): string {
		return serialize(this.element).replace(/ /g, ' ');
	}

	clear(): void {
		this.element.textContent = '';
		this.changed();
	}

	focus(): void {
		this.element.focus();
	}

	/** Puts `text` where the caret is, as plain text. */
	insertText(text: string): void {
		this.insertNodes([this.element.ownerDocument.createTextNode(text)]);
	}

	/** Puts a pill for `ref` where the caret is, with a space after it. */
	insertReference(ref: Pick<CodeReference, 'path' | 'startLine' | 'endLine'>): void {
		const range = this.caret();
		const before = range ? textBefore(this.element, range) : this.value;
		const doc = this.element.ownerDocument;
		const nodes: Node[] = [];
		if (before && !/\s$/.test(before)) {
			nodes.push(doc.createTextNode(' '));
		}
		nodes.push(createPill(ref), doc.createTextNode(' '));
		this.insertNodes(nodes);
	}

	/** The selection inside the box, or a caret at its end. */
	private caret(): Range | undefined {
		const selection = getWindow(this.element).getSelection();
		if (selection && selection.rangeCount > 0) {
			const range = selection.getRangeAt(0);
			if (this.element.contains(range.commonAncestorContainer)) {
				return range;
			}
		}
		return undefined;
	}

	private insertNodes(nodes: Node[]): void {
		const selection = getWindow(this.element).getSelection();
		let range = this.caret();
		if (!range) {
			range = this.element.ownerDocument.createRange();
			range.selectNodeContents(this.element);
			range.collapse(false);
		}
		range.deleteContents();
		for (const node of nodes) {
			range.insertNode(node);
			range.setStartAfter(node);
			range.collapse(true);
		}
		selection?.removeAllRanges();
		selection?.addRange(range);
		this.changed();
	}

	/** Backspace or Delete next to a pill removes the whole pill. */
	private onKeyDown(e: KeyboardEvent): void {
		// VS Code sends Select All and Undo/Redo to the last editor unless focus is
		// in an <input> or <textarea>; this box handles them itself.
		if ((e.metaKey || e.ctrlKey) && !e.altKey && /^[azy]$/i.test(e.key)) {
			e.stopPropagation();
			return;
		}
		if (e.key !== 'Backspace' && e.key !== 'Delete') {
			return;
		}
		const range = this.caret();
		if (!range || !range.collapsed) {
			return; // a selection: the browser deletes it, pills and all
		}
		const pill = e.key === 'Backspace' ? nodeBefore(range) : nodeAfter(range);
		if (pill instanceof HTMLElement && pill.classList.contains(PILL)) {
			e.preventDefault();
			// Keep the caret where the pill was, inside the box.
			const caret = this.element.ownerDocument.createRange();
			caret.setStartBefore(pill);
			caret.collapse(true);
			pill.remove();
			this.select(caret);
			this.changed();
		}
	}

	private select(range: Range): void {
		const selection = getWindow(this.element).getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
	}

	private changed(): void {
		// An emptied contenteditable can keep a stray <br>; drop it so the placeholder shows.
		if (!this.value.trim() && !this.element.querySelector(`.${PILL}`) && this.element.childNodes.length > 0) {
			const hadCaret = !!this.caret();
			this.element.textContent = '';
			if (hadCaret) {
				const caret = this.element.ownerDocument.createRange();
				caret.setStart(this.element, 0);
				this.select(caret);
			}
		}
		this.element.classList.toggle('empty', this.element.childNodes.length === 0);
		this._onDidChange.fire();
	}
}

/** A pill for `ref`: the file name and lines, with the full label in `data-label`. */
export function createPill(ref: Pick<CodeReference, 'path' | 'startLine' | 'endLine'>): HTMLElement {
	const label = referenceLabel(ref);
	const pill = $(`span.${PILL}`, { contenteditable: 'false', 'data-label': label, title: label.slice(1) });
	append(pill, $('span.codicon.codicon-file-code'));
	const lines = ref.startLine === ref.endLine ? `${ref.startLine}` : `${ref.startLine}-${ref.endLine}`;
	append(pill, $('span.hydra-pill-text')).textContent = `${basename(ref.path)}:${lines}`;
	return pill;
}

/** `text` with each `@path:lines` drawn as a pill, for the transcript. */
export function renderWithPills(container: HTMLElement, text: string): void {
	let at = 0;
	for (const ref of referencesIn(text)) {
		const index = text.indexOf(ref.label, at);
		if (index < 0) {
			continue;
		}
		container.append(text.slice(at, index), createPill(ref));
		at = index + ref.label.length;
	}
	container.append(text.slice(at));
}

function serialize(root: Node): string {
	let out = '';
	const walk = (node: Node) => {
		for (const child of node.childNodes) {
			if (child.nodeType === Node.TEXT_NODE) {
				out += (child as Text).data;
			} else if (child instanceof HTMLElement) {
				if (child.classList.contains(PILL)) {
					out += child.dataset.label ?? '';
				} else if (child.tagName === 'BR') {
					// The <br> that keeps an empty line open is not a line of its own.
					if (child.nextSibling || child.parentNode === root) {
						out += '\n';
					}
				} else if (child.tagName === 'DIV' || child.tagName === 'P') {
					if (out && !out.endsWith('\n')) {
						out += '\n';
					}
					walk(child);
				} else {
					walk(child);
				}
			}
		}
	};
	walk(root);
	return out;
}

/** The text between the start of `root` and the caret. */
function textBefore(root: HTMLElement, range: Range): string {
	const before = range.cloneRange();
	before.collapse(true);
	before.setStart(root, 0);
	return before.toString();
}

/** The node right before the caret, skipping empty text. */
function nodeBefore(range: Range): Node | null {
	const { startContainer: node, startOffset: offset } = range;
	if (node.nodeType === Node.TEXT_NODE) {
		if (offset > 0) {
			return null;
		}
		return previousNonEmpty(node.previousSibling);
	}
	return previousNonEmpty(node.childNodes[offset - 1] ?? null);
}

function nodeAfter(range: Range): Node | null {
	const { endContainer: node, endOffset: offset } = range;
	if (node.nodeType === Node.TEXT_NODE) {
		if (offset < (node as Text).data.length) {
			return null;
		}
		return nextNonEmpty(node.nextSibling);
	}
	return nextNonEmpty(node.childNodes[offset] ?? null);
}

function previousNonEmpty(node: Node | null): Node | null {
	while (node && node.nodeType === Node.TEXT_NODE && (node as Text).data === '') {
		node = node.previousSibling;
	}
	return node;
}

function nextNonEmpty(node: Node | null): Node | null {
	while (node && node.nodeType === Node.TEXT_NODE && (node as Text).data === '') {
		node = node.nextSibling;
	}
	return node;
}
