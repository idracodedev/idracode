/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { InlineCompletion, InlineCompletionContext, InlineCompletions, InlineCompletionsProvider } from '../../../../editor/common/languages.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IPiHostService, ModelRef } from '../../../../platform/hydra/common/piHost.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditHistory, formatHunks } from './editHistory.js';
import { displayPath } from './editorContext.js';
import { HydraCommands, HydraSettings } from './hydra.js';
import { parseModelSetting } from './modelSetting.js';

const CURSOR = '<|cursor|>';
const REGION_START = '<|region_start|>';
const REGION_END = '<|region_end|>';
const PREFIX_LINES = 80;
const SUFFIX_LINES = 40;
/** The editable region: this many lines above the cursor and below it. */
const REGION_ABOVE = 3;
const REGION_BELOW = 8;
const MAX_LINES = 12;
const SCHEMES = new Set<string>([Schemas.file, Schemas.untitled, Schemas.vscodeRemote]);

const SYSTEM_PROMPT = [
	'You predict the next edit a programmer makes. You see their recent edits, then the file they are in.',
	`Part of the file is marked as the editable region, between ${REGION_START} and ${REGION_END}; ${CURSOR} is where their cursor is.`,
	'Rewrite the region as it will look after their next edit: finish what they are typing, or carry a change they just made (a rename, a new parameter, a pattern) to the lines that still need it.',
	`Reply with only the region: ${REGION_START}, its new text without ${CURSOR}, then ${REGION_END}. No explanation, no markdown fences.`,
	'If no edit is likely, reply with the region unchanged.',
].join('\n');

/** A suggestion as offsets in the document, so it can be checked against later typing. */
interface Suggestion {
	/** Offsets of the replaced text; equal for an insert. */
	start: number;
	end: number;
	text: string;
}

/** What a request was for, so later requests can reuse its answer. */
interface Request {
	uri: string;
	/** Document text from the start of the window to the cursor, and from the cursor to the end of the window. */
	prefix: string;
	suffix: string;
	/** Offset of the cursor. */
	offset: number;
	requestId: string;
	result: Promise<Suggestion | undefined>;
	settled: boolean;
}

/**
 * Cursor-style autocomplete through pi. A model with a fill-in-the-middle
 * endpoint (Codestral, DeepSeek) fills in the text at the cursor; any other
 * model rewrites a few lines around the cursor given the user's recent edits,
 * so it can also suggest the next edit elsewhere in those lines.
 * Answers are reused while the user types what they suggest.
 */
class HydraAutocomplete extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.hydraAutocomplete';

	private readonly registration = this._register(new MutableDisposable());
	private readonly history: EditHistory;
	/** The last error shown, so a failing model doesn't notify on every keystroke. */
	private shownError: string | undefined;
	/** The latest request, running or done. */
	private last: Request | undefined;
	private nextId = 0;

	constructor(
		@ILanguageFeaturesService private readonly languageFeatures: ILanguageFeaturesService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IPiHostService private readonly piHost: IPiHostService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IInstantiationService instantiationService: IInstantiationService,
		@INotificationService private readonly notificationService: INotificationService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
		this.history = this._register(instantiationService.createInstance(EditHistory));
		this.update();
		this._register(configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(HydraSettings.autocompleteEnabled) || e.affectsConfiguration(HydraSettings.autocompleteModel) || e.affectsConfiguration(HydraSettings.autocompleteDelay)) {
				this.last = undefined;
				this.update();
			}
		}));
	}

	/** Registers the provider only while autocomplete is on and has a model. */
	private update(): void {
		const enabled = this.configurationService.getValue<boolean>(HydraSettings.autocompleteEnabled) !== false;
		const model = parseModelSetting(this.configurationService.getValue<string>(HydraSettings.autocompleteModel));
		if (!enabled || !model) {
			this.registration.clear();
			return;
		}
		const provider: InlineCompletionsProvider = {
			displayName: 'Hydra',
			groupId: 'hydra',
			debounceDelayMs: this.configurationService.getValue<number>(HydraSettings.autocompleteDelay) || 300,
			provideInlineCompletions: (textModel, position, context, token) => this.provide(textModel, position, context, token),
			disposeInlineCompletions: () => { },
		};
		this.registration.value = this.languageFeatures.inlineCompletionsProvider.register('*', provider);
	}

	private async provide(model: ITextModel, position: Position, context: InlineCompletionContext, token: CancellationToken): Promise<InlineCompletions | undefined> {
		const modelRef = parseModelSetting(this.configurationService.getValue<string>(HydraSettings.autocompleteModel));
		if (!modelRef || !SCHEMES.has(model.uri.scheme) || context.selectedSuggestionInfo) {
			return undefined;
		}
		const after = model.getLineContent(position.lineNumber).slice(position.column - 1);
		// Right in front of a word (mid-word, or at the start of a line of code) a completion gets in the way.
		if (/^\w/.test(after)) {
			return undefined;
		}
		const firstLine = Math.max(1, position.lineNumber - PREFIX_LINES + 1);
		const lastLine = Math.min(model.getLineCount(), position.lineNumber + SUFFIX_LINES);
		const prefix = model.getValueInRange(new Range(firstLine, 1, position.lineNumber, position.column));
		const suffix = model.getValueInRange(new Range(position.lineNumber, position.column, lastLine, model.getLineMaxColumn(lastLine)));
		const offset = model.getOffsetAt(position);
		const uri = model.uri.toString();

		// Typing along a suggestion, or past the text a running request was for:
		// that answer still holds, minus what has been typed since.
		const previous = this.last;
		if (previous && previous.uri === uri && extends_(previous, prefix, suffix, offset)) {
			const suggestion = await previous.result;
			if (token.isCancellationRequested) {
				return undefined;
			}
			const typed = prefix.slice(prefix.length - (offset - previous.offset));
			const rest = suggestion && remainder(suggestion, previous.offset, typed);
			if (rest !== undefined) {
				return this.toItems(model, position, context, rest);
			}
			if (offset === previous.offset) {
				return undefined; // same spot, same text: asking again gives the same answer
			}
		}

		if (previous && !previous.settled) {
			void this.piHost.call('cancelComplete', { requestId: previous.requestId }).catch(() => undefined);
		}
		const request: Request = { uri, prefix, suffix, offset, requestId: `autocomplete-${++this.nextId}`, result: undefined!, settled: false };
		request.result = this.request(model, position, modelRef, request).finally(() => request.settled = true);
		this.last = request;
		// A cancelled token doesn't stop the request: the next keystroke may still use its answer.
		const suggestion = await request.result;
		if (token.isCancellationRequested || !suggestion) {
			return undefined;
		}
		return this.toItems(model, position, context, suggestion);
	}

	private async request(model: ITextModel, position: Position, modelRef: ModelRef, request: Request): Promise<Suggestion | undefined> {
		const line = position.lineNumber;
		const before = model.getLineContent(line).slice(0, position.column - 1);
		const afterOnLine = model.getLineContent(line).slice(position.column - 1);
		const regionStart = Math.max(1, line - REGION_ABOVE);
		const regionEnd = Math.min(model.getLineCount(), line + REGION_BELOW);
		const regionRange = new Range(regionStart, 1, regionEnd, model.getLineMaxColumn(regionEnd));
		const region = model.getValueInRange(regionRange);
		const regionOffset = model.getOffsetAt(regionRange.getStartPosition());
		const cursorInRegion = request.offset - regionOffset;

		const firstLine = Math.max(1, line - PREFIX_LINES + 1);
		const lastLine = Math.min(model.getLineCount(), line + SUFFIX_LINES);
		const above = regionStart > firstLine ? model.getValueInRange(new Range(firstLine, 1, regionStart, 1)) : '';
		const below = regionEnd < lastLine ? model.getValueInRange(new Range(regionEnd, model.getLineMaxColumn(regionEnd), lastLine, model.getLineMaxColumn(lastLine))) : '';
		const edits = formatHunks(this.history.recent());
		const prompt = [
			edits ? `Recent edits:\n${edits}\n` : 'Recent edits: none\n',
			`File: ${displayPath(this.workspace, model.uri)} (${model.getLanguageId()})`,
			`${above}${REGION_START}\n${region.slice(0, cursorInRegion)}${CURSOR}${region.slice(cursorInRegion)}\n${REGION_END}${below}`,
		].join('\n');

		try {
			const result = await this.piHost.call('complete', {
				requestId: request.requestId,
				model: modelRef,
				system: SYSTEM_PROMPT,
				prompt,
				maxTokens: 512,
				temperature: 0,
				stopAfter: REGION_END,
				// Text after the cursor on this line: an insert there stays on the line.
				fim: { prefix: request.prefix, suffix: request.suffix, maxLines: afterOnLine.trim() ? 1 : MAX_LINES },
			});
			this.shownError = undefined;
			if (result.fim) {
				const text = cleanCompletion(result.text, before, request.suffix, afterOnLine.trim() !== '');
				return text ? { start: request.offset, end: request.offset, text } : undefined;
			}
			const rewritten = parseRegion(result.text);
			if (rewritten === undefined) {
				return undefined;
			}
			const edit = regionEdit(region, rewritten, cursorInRegion);
			return edit && { start: regionOffset + edit.start, end: regionOffset + edit.end, text: edit.text };
		} catch (err) {
			this.reportError(modelRef, err);
			return undefined; // no suggestion this time
		}
	}

	/** Tells the user why autocomplete gives nothing, once per distinct error. */
	private reportError(model: ModelRef, err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		if (/cancel|abort/i.test(message) || message === this.shownError) {
			return;
		}
		this.shownError = message;
		this.notificationService.prompt(
			Severity.Warning,
			localize('hydra.autocomplete.failed', "Autocomplete with {0}/{1} failed: {2}", model.provider, model.id, message),
			[{ label: localize('hydra.autocomplete.openSettings', "Open Hydra Settings"), run: () => this.commandService.executeCommand(HydraCommands.openPiSettings) }],
		);
	}

	/** The suggestion as ghost text when it inserts at the cursor, else as an inline edit. */
	private toItems(model: ITextModel, position: Position, context: InlineCompletionContext, suggestion: Suggestion): InlineCompletions | undefined {
		const cursor = model.getOffsetAt(position);
		const range = Range.fromPositions(model.getPositionAt(suggestion.start), model.getPositionAt(suggestion.end));
		let item: InlineCompletion;
		if (suggestion.start === cursor && suggestion.end === cursor) {
			item = { insertText: suggestion.text, range };
		} else if (context.includeInlineEdits) {
			item = { insertText: suggestion.text, range, isInlineEdit: true };
		} else {
			return undefined;
		}
		return { items: [item] };
	}
}

/** Whether the document now is the one `request` saw, with only more text typed at its cursor. */
function extends_(request: Request, prefix: string, suffix: string, offset: number): boolean {
	const typed = offset - request.offset;
	if (typed < 0 || suffix !== request.suffix) {
		return false;
	}
	// The window may have moved down with a new line, so one prefix ends the other.
	const head = prefix.slice(0, prefix.length - typed);
	return head.length >= request.prefix.length ? head.endsWith(request.prefix) : request.prefix.endsWith(head);
}

/**
 * What is left of `suggestion` (made with the cursor at `offset`) after the
 * user typed `typed` there, or `undefined` when the typing went another way.
 */
export function remainder(suggestion: Suggestion, offset: number, typed: string): Suggestion | undefined {
	if (suggestion.start !== offset || suggestion.end !== offset) {
		// An edit elsewhere is unaffected by typing at the cursor if it lies after it.
		if (!typed) {
			return suggestion;
		}
		return suggestion.start >= offset ? { start: suggestion.start + typed.length, end: suggestion.end + typed.length, text: suggestion.text } : undefined;
	}
	if (!suggestion.text.startsWith(typed) || suggestion.text.length === typed.length) {
		return undefined;
	}
	const at = offset + typed.length;
	return { start: at, end: at, text: suggestion.text.slice(typed.length) };
}

/** The region text out of the model's reply, or `undefined` when it isn't there. */
export function parseRegion(raw: string): string | undefined {
	const text = raw.replace(/\r\n?/g, '\n');
	const start = text.indexOf(REGION_START);
	const end = text.indexOf(REGION_END, start + 1);
	if (start < 0 || end < 0) {
		return undefined;
	}
	let region = text.slice(start + REGION_START.length, end).replace(CURSOR, '');
	if (region.startsWith('\n')) {
		region = region.slice(1);
	}
	if (region.endsWith('\n')) {
		region = region.slice(0, -1);
	}
	return region;
}

/**
 * The smallest change that turns `before` into `after`, as offsets into
 * `before`. A pure insert that could sit at the cursor is put there, so it
 * shows as ghost text.
 */
export function regionEdit(before: string, after: string, cursor: number): Suggestion | undefined {
	if (before === after) {
		return undefined;
	}
	const head = before.slice(0, cursor);
	const tail = before.slice(cursor);
	if (after.length > before.length && after.startsWith(head) && after.endsWith(tail)) {
		return { start: cursor, end: cursor, text: after.slice(cursor, after.length - tail.length) };
	}
	let start = 0;
	while (start < before.length && start < after.length && before[start] === after[start]) {
		start++;
	}
	let end = 0;
	while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) {
		end++;
	}
	// Whole lines read better as an edit than a few characters scattered across them.
	let from = before.lastIndexOf('\n', start - 1) + 1;
	let to = before.indexOf('\n', before.length - end);
	if (to < 0) {
		to = before.length;
	}
	const afterTo = after.length - (before.length - to);
	from = Math.min(from, start);
	return { start: from, end: to, text: after.slice(from, afterTo) };
}

/** Trims what a fill-in-the-middle model said down to text that fits at the cursor. */
export function cleanCompletion(raw: string, before: string, suffix: string, singleLine: boolean): string {
	let text = raw.replace(/\r\n?/g, '\n');
	const fenced = text.match(/^\s*(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/);
	if (fenced) {
		text = fenced[2];
	}
	text = text.replace(CURSOR, '');
	// Models like to start over from the beginning of the line.
	const typed = before.trimStart();
	if (typed && text.trimStart().startsWith(typed)) {
		text = text.trimStart().slice(typed.length);
	}
	let lines = text.split('\n');
	if (singleLine) {
		lines = lines.slice(0, 1);
	}
	// Drop lines that are already there right after the cursor.
	const next = suffix.split('\n').map(l => l.trim()).filter(Boolean);
	if (next.length > 0) {
		const cut = lines.findIndex((l, i) => i > 0 && l.trim() === next[0]);
		if (cut > 0) {
			lines = lines.slice(0, cut);
		}
	}
	lines = lines.slice(0, MAX_LINES);
	while (lines.length > 1 && lines[lines.length - 1].trim() === '') {
		lines.pop();
	}
	text = lines.join('\n');
	// ...and the rest of the current line if the model repeated it.
	const rest = suffix.split('\n')[0].trim();
	if (rest && text.trimEnd().endsWith(rest)) {
		text = text.trimEnd().slice(0, -rest.length);
	}
	return text.trim() ? text : '';
}

registerWorkbenchContribution2(HydraAutocomplete.ID, HydraAutocomplete, WorkbenchPhase.AfterRestored);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.toggleAutocomplete,
			title: localize2('hydra.toggleAutocomplete', "Toggle Autocomplete"),
			category: localize2('hydra.category', "Hydra"),
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const configurationService = accessor.get(IConfigurationService);
		const enabled = configurationService.getValue<boolean>(HydraSettings.autocompleteEnabled) !== false;
		await configurationService.updateValue(HydraSettings.autocompleteEnabled, !enabled, ConfigurationTarget.USER);
	}
});
