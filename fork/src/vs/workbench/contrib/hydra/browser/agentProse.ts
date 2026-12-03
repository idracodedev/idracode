/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { getWindow } from '../../../../base/browser/dom.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IMarkdownRendererService } from '../../../../platform/markdown/browser/markdownRenderer.js';

export interface ProseHooks {
	/** Handles a clicked link instead of the default opener. */
	readonly onLink?: (href: string) => void;
	/** Rewrites a link target before it is sanitized, e.g. a relative path into a file URI. */
	readonly transformLink?: (href: string) => string;
	/** Runs after each render, e.g. to turn paths into links. */
	readonly afterRender?: (element: HTMLElement) => void;
}

/** How often a streaming answer is re-rendered. Deltas in between are batched. */
const RENDER_INTERVAL_MS = 50;

/**
 * One block of agent prose that grows as text deltas stream in, rendered as
 * markdown. The model's text is untrusted: no HTML, no command links.
 */
export class StreamingMarkdown extends Disposable {

	private text = '';
	private timer: number | undefined;
	private readonly rendered = this._register(new MutableDisposable());

	constructor(
		readonly element: HTMLElement,
		private readonly onRender: () => void,
		private readonly hooks: ProseHooks,
		@IMarkdownRendererService private readonly renderer: IMarkdownRendererService,
	) {
		super();
	}

	get value(): string {
		return this.text;
	}

	append(delta: string): void {
		this.text += delta;
		if (this.timer === undefined) {
			this.timer = getWindow(this.element).setTimeout(() => this.flush(), RENDER_INTERVAL_MS);
		}
	}

	/** Render whatever has arrived now (call when the block ends). */
	flush(): void {
		if (this.timer !== undefined) {
			getWindow(this.element).clearTimeout(this.timer);
			this.timer = undefined;
		}
		const markdown = new MarkdownString(this.text, { isTrusted: false, supportHtml: false, supportThemeIcons: false });
		const actionHandler = this.hooks.onLink && ((href: string) => this.hooks.onLink!(href));
		const transformUri = this.hooks.transformLink && ((href: string, kind: 'link' | 'image') => kind === 'link' ? this.hooks.transformLink!(href) : href);
		this.rendered.value = this.renderer.render(markdown, { asyncRenderCallback: this.onRender, actionHandler, transformUri }, this.element);
		this.hooks.afterRender?.(this.element);
		this.onRender();
	}

	override dispose(): void {
		if (this.timer !== undefined) {
			getWindow(this.element).clearTimeout(this.timer);
			this.timer = undefined;
		}
		super.dispose();
	}
}
