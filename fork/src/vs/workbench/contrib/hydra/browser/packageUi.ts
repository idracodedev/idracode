/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * What pi packages show through `ctx.ui`, drawn in the agent view: their
 * questions as cards in the transcript (styled like approval cards), and
 * their status lines and widgets in a strip above the message box.
 */

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { HydraAgentEvent } from '../../../../platform/hydra/common/piHost.js';

export type UiRequest = Extract<HydraAgentEvent, { type: 'uiRequest' }>;
/** A string or boolean answer; undefined: cancelled. */
export type UiAnswer = string | boolean | undefined;

/** Packages style their text for pi's terminal; the escape codes mean nothing here. */
export function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/** A package's question in the transcript. `answer` is called once, with the user's answer. */
export class QuestionCard {
	readonly element: HTMLElement;
	private readonly actions: HTMLElement;
	private settled = false;

	constructor(container: HTMLElement, request: UiRequest, private readonly answer: (value: UiAnswer) => void, store: DisposableStore) {
		const title = stripAnsi(request.title);
		this.element = append(container, $('.hydra-approval.hydra-question', { role: 'group', 'aria-label': title }));
		this.element.dataset.kind = request.kind;
		append(this.element, $('.hydra-approval-title')).textContent = title;
		if (request.message) {
			append(this.element, $('.hydra-question-message')).textContent = stripAnsi(request.message);
		}
		let field: HTMLInputElement | HTMLTextAreaElement | undefined;
		if (request.kind === 'input') {
			field = append(this.element, $('input.hydra-question-field', { type: 'text', placeholder: stripAnsi(request.placeholder ?? ''), 'aria-label': title })) as HTMLInputElement;
		} else if (request.kind === 'editor') {
			field = append(this.element, $('textarea.hydra-question-field', { rows: '6', 'aria-label': title })) as HTMLTextAreaElement;
			field.value = request.prefill ?? '';
		}
		this.actions = append(this.element, $('.hydra-approval-actions'));
		const button = (label: string, primary: boolean, value: () => UiAnswer) => {
			const b = append(this.actions, $(`button${primary ? '.primary' : ''}`, { type: 'button', title: label })) as HTMLButtonElement;
			b.textContent = label;
			store.add(addDisposableListener(b, EventType.CLICK, () => this.choose(value(), label)));
			return b;
		};
		let first: HTMLElement;
		switch (request.kind) {
			case 'confirm':
				first = button(localize('hydra.question.yes', "Yes"), true, () => true);
				button(localize('hydra.question.no', "No"), false, () => false);
				break;
			case 'select': {
				const options = request.options ?? [];
				const list = append(this.actions, $('.hydra-question-options', { role: 'listbox', 'aria-label': title }));
				this.actions.prepend(list);
				first = list;
				options.forEach((option, i) => {
					const label = stripAnsi(option);
					const b = append(list, $('button.hydra-question-option', { type: 'button', role: 'option', title: label })) as HTMLButtonElement;
					b.textContent = label;
					if (i === 0) {
						first = b;
					}
					store.add(addDisposableListener(b, EventType.CLICK, () => this.choose(option, label)));
				});
				button(localize('hydra.question.cancel', "Cancel"), false, () => undefined);
				break;
			}
			default: {
				const input = field!;
				first = input;
				button(localize('hydra.question.ok', "OK"), true, () => input.value);
				button(localize('hydra.question.cancel', "Cancel"), false, () => undefined);
				store.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
					const event = new StandardKeyboardEvent(e);
					// A one-line input sends on Enter; the editor on Cmd/Ctrl+Enter, so Enter can add lines.
					if (event.keyCode === KeyCode.Enter && (request.kind === 'input' || event.ctrlKey || event.metaKey)) {
						event.preventDefault();
						this.choose(input.value, input.value);
					} else if (event.keyCode === KeyCode.Escape) {
						event.preventDefault();
						event.stopPropagation();
						this.choose(undefined, localize('hydra.question.cancel', "Cancel"));
					}
				}));
			}
		}
		if (request.kind === 'select' || request.kind === 'confirm') {
			store.add(addDisposableListener(this.element, EventType.KEY_DOWN, e => {
				const event = new StandardKeyboardEvent(e);
				if (event.keyCode === KeyCode.Escape) {
					event.preventDefault();
					event.stopPropagation();
					this.choose(undefined, localize('hydra.question.cancel', "Cancel"));
				}
			}));
		}
		first.focus();
	}

	private choose(value: UiAnswer, label: string): void {
		if (this.settled) {
			return;
		}
		const outcome = value === undefined ? localize('hydra.question.cancelled', "Cancelled")
			: this.element.dataset.kind === 'editor' ? localize('hydra.question.edited', "Answered")
				: label.length > 80 ? label.slice(0, 79) + '…' : label;
		this.settle(outcome);
		this.answer(value);
	}

	/** The question is answered or moot: the controls give way to `outcome`. */
	settle(outcome: string): void {
		if (this.settled) {
			return;
		}
		this.settled = true;
		this.element.classList.add('settled');
		this.element.querySelector('.hydra-question-field')?.remove();
		clearNode(this.actions);
		append(this.actions, $('span.hydra-approval-outcome')).textContent = outcome;
	}
}

/** Package status lines and widgets, above the message box; hidden while there are none. */
export class PackageStatusStrip {
	private readonly statuses = new Map<string, string>();
	private readonly widgets = new Map<string, string[]>();

	constructor(private readonly element: HTMLElement) {
		this.render();
	}

	setStatus(key: string, text: string | undefined): void {
		if (text) {
			this.statuses.set(key, stripAnsi(text));
		} else {
			this.statuses.delete(key);
		}
		this.render();
	}

	setWidget(key: string, lines: string[] | undefined): void {
		if (lines?.length) {
			this.widgets.set(key, lines.map(stripAnsi));
		} else {
			this.widgets.delete(key);
		}
		this.render();
	}

	clear(): void {
		this.statuses.clear();
		this.widgets.clear();
		this.render();
	}

	private render(): void {
		clearNode(this.element);
		for (const [key, lines] of this.widgets) {
			const widget = append(this.element, $('.hydra-package-widget'));
			widget.dataset.key = key;
			widget.textContent = lines.join('\n');
		}
		if (this.statuses.size) {
			const row = append(this.element, $('.hydra-package-statuses'));
			for (const [key, text] of this.statuses) {
				const status = append(row, $('span.hydra-package-status', { title: key }));
				status.dataset.key = key;
				status.textContent = text;
			}
		}
		this.element.hidden = !this.statuses.size && !this.widgets.size;
	}
}
