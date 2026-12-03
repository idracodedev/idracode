/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute, join, normalize } from '../../../../base/common/path.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';

/** A file (and maybe a position in it) the agent mentions. */
export interface FileRef {
	readonly uri: URI;
	readonly line?: number;
	readonly column?: number;
	/** Last line of a range such as `:69-75`, selected when the file opens. */
	readonly endLine?: number;
}

/** CSS class of an element that opens a file when clicked; `data-uri`, `data-line`, `data-column` say where. */
export const FILE_LINK_CLASS = 'hydra-file-link';

// path, path:12, path:12:3, path:12-20 or path:12–20 (a range), path#L12, path#L12C3, path#L12-L20
const REF = /^(.+?)(?::(\d+)(?::(\d+)|[-–—](\d+))?|#L(\d+)(?:C(\d+))?(?:[-–—]L?(\d+))?)?$/;

/**
 * The file `text` names, resolved against `cwd`, if it looks like a path:
 * no spaces, no URL scheme, and a folder separator or a file extension.
 * Whether the file exists is checked separately (see {@link FileLinkResolver}).
 */
export function parseFileRef(text: string, cwd: string): FileRef | undefined {
	let value = text.trim().replace(/^['"`]|['"`]$/g, '');
	if (!value || value.length > 400 || /\s/.test(value)) {
		return undefined;
	}
	if (value.startsWith('file://')) {
		try {
			const uri = URI.parse(value);
			value = uri.fsPath + (uri.fragment ? '#' + uri.fragment : '');
		} catch {
			return undefined;
		}
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
		return undefined;
	}
	const match = REF.exec(value);
	if (!match) {
		return undefined;
	}
	const path = match[1].replace(/^\.\//, '');
	if (!path.includes('/') && !/\.[a-z0-9]{1,10}$/i.test(path)) {
		return undefined;
	}
	const line = Number(match[2] ?? match[5]) || undefined;
	const column = Number(match[3] ?? match[6]) || undefined;
	const end = Number(match[4] ?? match[7]) || undefined;
	const endLine = line && end && end > line ? end : undefined;
	const fsPath = isAbsolute(path) ? normalize(path) : join(cwd, path);
	return { uri: URI.file(fsPath), line, column, endLine };
}

/**
 * A markdown link target the sanitizer keeps: a relative path (which it would
 * read as a URL scheme, `package.json:1`) becomes an absolute file URI with
 * the position as `#L1C2`. Real URLs are left alone.
 */
export function fileLinkTarget(href: string, cwd: string): string {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href) || /^(mailto|command):/i.test(href) || href.startsWith('#')) {
		return href;
	}
	let text = href;
	try {
		text = decodeURIComponent(href);
	} catch {
		// keep it as written
	}
	const ref = parseFileRef(text, cwd);
	if (!ref) {
		return href;
	}
	const fragment = ref.line ? `L${ref.line}${ref.column ? `C${ref.column}` : ''}${ref.endLine ? `-L${ref.endLine}` : ''}` : '';
	return ref.uri.with({ fragment }).toString();
}

/** Marks `el` as a link to `ref`. */
export function markFileLink(el: HTMLElement, ref: FileRef): void {
	el.classList.add(FILE_LINK_CLASS);
	el.dataset.uri = ref.uri.toString();
	if (ref.line) {
		el.dataset.line = String(ref.line);
	}
	if (ref.column) {
		el.dataset.column = String(ref.column);
	}
	if (ref.endLine) {
		el.dataset.endLine = String(ref.endLine);
	}
	el.tabIndex = 0;
	el.setAttribute('role', 'link');
	el.title = isMacintosh
		? localize('hydra.fileLinkMac', "Open beside the agent (Cmd+click: open in a full editor)")
		: localize('hydra.fileLink', "Open beside the agent (Ctrl+click: open in a full editor)");
}

/** The ref of a link marked with {@link markFileLink}. */
export function fileRefOf(el: HTMLElement): FileRef | undefined {
	if (!el.dataset.uri) {
		return undefined;
	}
	return { uri: URI.parse(el.dataset.uri), line: Number(el.dataset.line) || undefined, column: Number(el.dataset.column) || undefined, endLine: Number(el.dataset.endLine) || undefined };
}

/** Whether a click or key press asks for a full editor (Cmd/Ctrl held). */
export function wantsFullEditor(e: MouseEvent | KeyboardEvent): boolean {
	return isMacintosh ? e.metaKey : e.ctrlKey;
}

/**
 * Turns paths in the transcript into links, but only to files that exist.
 * Existence is cached for a few seconds, as a streaming answer is re-rendered
 * many times and a file the agent creates should become a link soon after.
 */
export class FileLinkResolver {

	private readonly known = new Map<string, { at: number; isFile: Promise<boolean> }>();

	constructor(private readonly fileService: IFileService) { }

	isFile(uri: URI): Promise<boolean> {
		const key = uri.toString();
		const now = Date.now();
		const cached = this.known.get(key);
		if (cached && now - cached.at < 5_000) {
			return cached.isFile;
		}
		const isFile = this.fileService.stat(uri).then(stat => stat.isFile, () => false);
		this.known.set(key, { at: now, isFile });
		if (this.known.size > 500) {
			this.known.delete(this.known.keys().next().value!);
		}
		return isFile;
	}

	/** Make inline code spans under `root` that name an existing file into links. */
	linkify(root: HTMLElement, cwd: string): void {
		for (const code of root.querySelectorAll<HTMLElement>('code')) {
			if (code.closest('pre, a') || code.classList.contains(FILE_LINK_CLASS)) {
				continue;
			}
			const ref = parseFileRef(code.textContent ?? '', cwd);
			if (ref) {
				void this.isFile(ref.uri).then(ok => ok && code.isConnected && markFileLink(code, ref));
			}
		}
	}

	/** Make `el`, whose text is a path, a link if that file exists. */
	linkifyPath(el: HTMLElement, path: string, cwd: string): void {
		const ref = parseFileRef(path, cwd);
		if (ref) {
			void this.isFile(ref.uri).then(ok => ok && markFileLink(el, ref));
		}
	}
}

/**
 * Open a file the agent mentions. By default it opens beside the agent: when
 * the agent fills the window, opening an editor brings the editor area back
 * next to it. With `full`, the agent makes way and the editor gets the window.
 */
export async function openFileRef(editorService: IEditorService, layout: IWorkbenchLayoutService, ref: FileRef, full: boolean): Promise<void> {
	// A range selects its whole lines; a line puts the cursor there.
	const selection = !ref.line ? undefined : ref.endLine
		? { startLineNumber: ref.line, startColumn: 1, endLineNumber: ref.endLine, endColumn: Number.MAX_SAFE_INTEGER }
		: { startLineNumber: ref.line, startColumn: ref.column ?? 1 };
	await editorService.openEditor({ resource: ref.uri, options: { selection, revealIfOpened: true } });
	if (full) {
		layout.setPartHidden(true, Parts.AUXILIARYBAR_PART);
	}
}
