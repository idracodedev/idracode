/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Brings a setup over from another VS Code-family editor (VS Code, Cursor,
 * VSCodium, Windsurf): user settings, keybindings, snippets and extensions.
 *
 * Everything is read from the other editor's default profile on disk; nothing
 * there is changed. What Idra already has wins: a setting set in Idra is kept,
 * a keybinding or snippet file it already has is not added again. Extensions
 * come from Idra's gallery (Open VSX), so ones only on Microsoft's marketplace
 * are reported, not copied. Theme settings are written last and only when the
 * theme exists, so a theme that didn't come over doesn't leave Idra on a fallback.
 *
 * IDRA_IMPORT_HOME replaces the home folder the editors are looked for in (tests).
 */

import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { parse } from '../../../../base/common/json.js';
import { isLinux, isWindows } from '../../../../base/common/platform.js';
import { env } from '../../../../base/common/process.js';
import { extUriBiasedIgnorePathCase, joinPath } from '../../../../base/common/resources.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IExtensionGalleryService } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { editorImportChannelName, readRecentsCommand } from '../../../../platform/hydra/common/editorImport.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProgressService, ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IRecentFolder, IRecentWorkspace, isRecentFolder, IWorkspacesService, restoreRecentlyOpened } from '../../../../platform/workspaces/common/workspaces.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IJSONEditingService, IJSONValue } from '../../../services/configuration/common/jsonEditing.js';
import { IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IWorkbenchThemeService } from '../../../services/themes/common/workbenchThemeService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { HydraCommands } from './hydra.js';

// --- what to take ---------------------------------------------------------------------------------

interface EditorKind {
	readonly name: string;
	/** Folder name under the OS's application data folder; settings are in its `User` folder. */
	readonly dataFolder: string;
	/** Folder under home holding `extensions`; state shared by all its profiles is in `<dotFolder>-shared`. */
	readonly dotFolder: string;
}

const EDITORS: readonly EditorKind[] = [
	{ name: 'Cursor', dataFolder: 'Cursor', dotFolder: '.cursor' },
	{ name: 'VS Code', dataFolder: 'Code', dotFolder: '.vscode' },
	{ name: 'VS Code Insiders', dataFolder: 'Code - Insiders', dotFolder: '.vscode-insiders' },
	{ name: 'VSCodium', dataFolder: 'VSCodium', dotFolder: '.vscode-oss' },
	{ name: 'Windsurf', dataFolder: 'Windsurf', dotFolder: '.windsurf' },
];

/** Settings that belong to the other editor's own AI, sync or updates, which mean nothing in Idra. */
const FOREIGN_SETTING_PREFIXES = ['cursor.', 'cursorpyright.', 'anysphere.', 'windsurf.', 'codeium.', 'github.copilot', 'chat.', 'inlineChat.', 'settingsSync.', 'sync.', 'update.'];

/** Written last, and only when Idra has the theme. */
const THEME_SETTINGS: ReadonlyArray<{ key: string; kind: 'color' | 'file' | 'product' }> = [
	{ key: 'workbench.colorTheme', kind: 'color' },
	{ key: 'workbench.preferredDarkColorTheme', kind: 'color' },
	{ key: 'workbench.preferredLightColorTheme', kind: 'color' },
	{ key: 'workbench.preferredHighContrastColorTheme', kind: 'color' },
	{ key: 'workbench.preferredHighContrastLightColorTheme', kind: 'color' },
	{ key: 'workbench.iconTheme', kind: 'file' },
	{ key: 'workbench.productIconTheme', kind: 'product' },
];

/** Commands of the other editor's own features. */
const FOREIGN_COMMAND = /^-?(cursor|composer|aichat|aipopup|windsurf|codeium|github\.copilot)\b/i;

/** Extensions that are part of the other editor, or that only work in Microsoft's builds. */
const UNPORTABLE_EXTENSION = /^(anysphere\.|codeium\.|github\.copilot|ms-vscode-remote\.|ms-vscode\.remote-|ms-vsliveshare\.|ms-python\.vscode-pylance$|ms-dotnettools\.)/i;

export function isForeignSetting(key: string): boolean {
	return FOREIGN_SETTING_PREFIXES.some(prefix => key.startsWith(prefix));
}

export function isUnportableExtension(id: string): boolean {
	return UNPORTABLE_EXTENSION.test(id);
}

/** The settings to add: not Idra's already, not the other editor's own, not themes. */
export function settingsToImport(source: Record<string, unknown>, existing: ReadonlySet<string>): [string, unknown][] {
	const themes = new Set(THEME_SETTINGS.map(t => t.key));
	return Object.entries(source).filter(([key]) => !existing.has(key) && !isForeignSetting(key) && !themes.has(key));
}

function keybindingKey(binding: Record<string, unknown>): string {
	return JSON.stringify([binding.key, binding.command, binding.when, binding.args]);
}

/** The keybindings to append: real ones, not already in Idra, not for the other editor's features. */
export function keybindingsToImport(source: readonly unknown[], existing: readonly unknown[]): Record<string, unknown>[] {
	const isBinding = (b: unknown): b is Record<string, unknown> => !!b && typeof b === 'object' && typeof (b as Record<string, unknown>).key === 'string' && typeof (b as Record<string, unknown>).command === 'string';
	const have = new Set(existing.filter(isBinding).map(keybindingKey));
	return source.filter(isBinding).filter(b => !FOREIGN_COMMAND.test(b.command as string) && !have.has(keybindingKey(b)));
}

/** Extension ids from an `extensions.json`, lowercased and deduplicated. */
export function extensionIdsFrom(json: unknown): string[] {
	if (!Array.isArray(json)) {
		return [];
	}
	const ids = json.map(e => e?.identifier?.id).filter((id): id is string => typeof id === 'string' && id.includes('.'));
	return [...new Set(ids.map(id => id.toLowerCase()))];
}

/** Extension ids from folder names like `publisher.name-1.2.3`, for installs without an `extensions.json`. */
export function extensionIdsFromFolders(names: readonly string[]): string[] {
	const ids = names.map(n => /^([a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*?)-\d+\.\d+/i.exec(n)?.[1]).filter((id): id is string => !!id);
	return [...new Set(ids.map(id => id.toLowerCase()))];
}

// --- reading the other editor --------------------------------------------------------------------

export interface EditorSetup {
	readonly editor: EditorKind;
	readonly userFolder: URI;
	readonly settings: Record<string, unknown>;
	readonly keybindings: unknown[];
	readonly snippets: URI[];
	readonly extensions: string[];
	/** Recently opened local folders and workspaces that still exist, most recent first. */
	readonly recents: (IRecentFolder | IRecentWorkspace)[];
	/** When its settings last changed, to offer the editor used most recently. */
	readonly lastUsed: number;
}

export const enum ImportPart { Settings = 'settings', Keybindings = 'keybindings', Snippets = 'snippets', Extensions = 'extensions', Recents = 'recents' }
const ALL_PARTS = [ImportPart.Settings, ImportPart.Keybindings, ImportPart.Snippets, ImportPart.Extensions, ImportPart.Recents];

export function isEmptySetup(setup: EditorSetup): boolean {
	return !Object.keys(setup.settings).length && !setup.keybindings.length && !setup.snippets.length && !setup.extensions.length && !setup.recents.length;
}

/** "1 setting, 3 keybindings" for whichever counts aren't zero. */
function counts(settings: number, keybindings: number, snippets: number, extensions: number, recents: number): string {
	const parts: string[] = [];
	if (settings) { parts.push(settings === 1 ? localize('idra.import.oneSetting', "1 setting") : localize('idra.import.settings', "{0} settings", settings)); }
	if (keybindings) { parts.push(keybindings === 1 ? localize('idra.import.oneKeybinding', "1 keybinding") : localize('idra.import.keybindings', "{0} keybindings", keybindings)); }
	if (snippets) { parts.push(snippets === 1 ? localize('idra.import.oneSnippet', "1 snippet file") : localize('idra.import.snippets', "{0} snippet files", snippets)); }
	if (extensions) { parts.push(extensions === 1 ? localize('idra.import.oneExtension', "1 extension") : localize('idra.import.extensions', "{0} extensions", extensions)); }
	if (recents) { parts.push(recents === 1 ? localize('idra.import.oneRecent', "1 recent project") : localize('idra.import.recents', "{0} recent projects", recents)); }
	return parts.join(', ');
}

export function describeSetup(setup: EditorSetup): string {
	return counts(Object.keys(setup.settings).length, setup.keybindings.length, setup.snippets.length, setup.extensions.length, setup.recents.length);
}

export interface ImportReport {
	settings: number;
	keptSettings: number;
	keybindings: number;
	snippets: number;
	installed: number;
	alreadyInstalled: number;
	/** Recent projects added to Idra's Open Recent list. */
	recents: number;
	/** Extensions Idra's gallery doesn't have or that failed to install. */
	missing: string[];
	/** Theme settings left out because Idra doesn't have the theme. */
	missingThemes: string[];
}

export class EditorImporter {

	constructor(
		@IFileService private readonly fileService: IFileService,
		@IPathService private readonly pathService: IPathService,
		@IUserDataProfileService private readonly profileService: IUserDataProfileService,
		@IJSONEditingService private readonly jsonEditing: IJSONEditingService,
		@IExtensionGalleryService private readonly gallery: IExtensionGalleryService,
		@IWorkbenchExtensionManagementService private readonly extensions: IWorkbenchExtensionManagementService,
		@IWorkbenchThemeService private readonly themes: IWorkbenchThemeService,
		@IWorkspacesService private readonly workspaces: IWorkspacesService,
		@IMainProcessService private readonly mainProcess: IMainProcessService,
		@ILogService private readonly log: ILogService,
	) { }

	/** The editors found on this machine with something to bring over, most recently used first. */
	async detect(): Promise<EditorSetup[]> {
		const override = env['IDRA_IMPORT_HOME'];
		const home = override ? URI.file(override) : await this.pathService.userHome();
		const appData = override
			? (isWindows ? joinPath(home, 'AppData', 'Roaming') : isLinux ? joinPath(home, '.config') : joinPath(home, 'Library', 'Application Support'))
			: isWindows ? (env['APPDATA'] ? URI.file(env['APPDATA']) : joinPath(home, 'AppData', 'Roaming'))
				: isLinux ? (env['XDG_CONFIG_HOME'] ? URI.file(env['XDG_CONFIG_HOME']) : joinPath(home, '.config'))
					: joinPath(home, 'Library', 'Application Support');
		const found = await Promise.all(EDITORS.map(editor => this.read(editor, joinPath(appData, editor.dataFolder, 'User'), joinPath(home, editor.dotFolder, 'extensions'), joinPath(home, `${editor.dotFolder}-shared`, 'sharedStorage', 'state.vscdb'))));
		return found.filter((s): s is EditorSetup => !!s && !isEmptySetup(s)).sort((a, b) => b.lastUsed - a.lastUsed);
	}

	private async readJson(resource: URI): Promise<unknown> {
		try {
			return parse((await this.fileService.readFile(resource)).value.toString(), [], { allowTrailingComma: true, allowEmptyContent: true });
		} catch {
			return undefined;
		}
	}

	private async children(folder: URI): Promise<{ resource: URI; name: string; isDirectory: boolean; mtime?: number }[]> {
		try {
			return (await this.fileService.resolve(folder, { resolveMetadata: true })).children ?? [];
		} catch {
			return [];
		}
	}

	private async read(editor: EditorKind, userFolder: URI, extensionsFolder: URI, sharedState: URI): Promise<EditorSetup | undefined> {
		const userFiles = await this.children(userFolder);
		const extensionFiles = await this.children(extensionsFolder);
		if (!userFiles.length && !extensionFiles.length) {
			return undefined;
		}
		const settings = await this.readJson(joinPath(userFolder, 'settings.json'));
		const keybindings = await this.readJson(joinPath(userFolder, 'keybindings.json'));
		const snippets = (await this.children(joinPath(userFolder, 'snippets')))
			.filter(f => !f.isDirectory && /\.(json|code-snippets)$/i.test(f.name))
			.map(f => f.resource);
		const extensionsJson = await this.readJson(joinPath(extensionsFolder, 'extensions.json'));
		const extensions = (extensionsJson !== undefined ? extensionIdsFrom(extensionsJson) : extensionIdsFromFolders(extensionFiles.filter(f => f.isDirectory).map(f => f.name)))
			.filter(id => !isUnportableExtension(id));
		const recents = await this.readRecents(userFolder, sharedState);
		const lastUsed = Math.max(0, ...userFiles.map(f => f.mtime ?? 0), ...extensionFiles.map(f => f.mtime ?? 0));
		return {
			editor,
			userFolder,
			settings: settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {},
			keybindings: Array.isArray(keybindings) ? keybindings : [],
			snippets,
			extensions,
			recents,
			lastUsed,
		};
	}

	/**
	 * The other editor's Open Recent folders and workspaces: local ones that
	 * still exist, not its own untitled workspaces. Newer versions keep the list
	 * in a database shared by all their profiles, older ones in the user's own.
	 */
	private async readRecents(userFolder: URI, sharedState: URI): Promise<(IRecentFolder | IRecentWorkspace)[]> {
		let stored: string | undefined;
		try {
			stored = await this.mainProcess.getChannel(editorImportChannelName).call<string | undefined>(readRecentsCommand, [sharedState.fsPath, joinPath(userFolder, 'globalStorage', 'state.vscdb').fsPath]);
		} catch {
			return [];
		}
		let data: object | undefined;
		try {
			data = stored ? JSON.parse(stored) : undefined;
		} catch {
			return [];
		}
		const candidates = restoreRecentlyOpened(data, this.log).workspaces.filter(recent => {
			const location = isRecentFolder(recent) ? recent.folderUri : recent.workspace.configPath;
			return !recent.remoteAuthority && location.scheme === Schemas.file && !extUriBiasedIgnorePathCase.isEqualOrParent(location, userFolder);
		});
		const exists = await Promise.all(candidates.map(recent => this.fileService.exists(isRecentFolder(recent) ? recent.folderUri : recent.workspace.configPath).catch(() => false)));
		return candidates.filter((_, i) => exists[i]);
	}

	async import(setup: EditorSetup, parts: ReadonlySet<ImportPart>, report: (message: string) => void): Promise<ImportReport> {
		const result: ImportReport = { settings: 0, keptSettings: 0, keybindings: 0, snippets: 0, installed: 0, alreadyInstalled: 0, recents: 0, missing: [], missingThemes: [] };
		const profile = this.profileService.currentProfile;

		if (parts.has(ImportPart.Settings)) {
			report(localize('idra.import.progress.settings', "Importing settings"));
			const current = await this.readJson(profile.settingsResource);
			const existing = new Set(current && typeof current === 'object' && !Array.isArray(current) ? Object.keys(current) : []);
			const entries = settingsToImport(setup.settings, existing);
			result.keptSettings = Object.keys(setup.settings).filter(key => existing.has(key) && !isForeignSetting(key)).length;
			if (entries.length) {
				await this.jsonEditing.write(profile.settingsResource, entries.map(([key, value]): IJSONValue => ({ path: [key], value })), true);
			}
			result.settings = entries.length;
		}

		if (parts.has(ImportPart.Keybindings) && setup.keybindings.length) {
			report(localize('idra.import.progress.keybindings', "Importing keybindings"));
			const current = await this.readJson(profile.keybindingsResource);
			if (!Array.isArray(current)) {
				// Missing or empty: JSON editing would start it as an object.
				await this.fileService.writeFile(profile.keybindingsResource, VSBuffer.fromString('[]'));
			}
			const added = keybindingsToImport(setup.keybindings, Array.isArray(current) ? current : []);
			if (added.length) {
				await this.jsonEditing.write(profile.keybindingsResource, added.map((value): IJSONValue => ({ path: [-1], value })), true);
			}
			result.keybindings = added.length;
		}

		if (parts.has(ImportPart.Snippets)) {
			for (const snippet of setup.snippets) {
				const target = joinPath(profile.snippetsHome, snippet.path.substring(snippet.path.lastIndexOf('/') + 1));
				if (!await this.fileService.exists(target)) {
					await this.fileService.copy(snippet, target);
					result.snippets++;
				}
			}
		}

		if (parts.has(ImportPart.Recents) && setup.recents.length) {
			report(localize('idra.import.progress.recents', "Adding recent projects"));
			// Idra's own recents stay on top; the other editor's follow in their order.
			const current = (await this.workspaces.getRecentlyOpened()).workspaces;
			const location = (recent: IRecentFolder | IRecentWorkspace) => isRecentFolder(recent) ? recent.folderUri : recent.workspace.configPath;
			const added = setup.recents.filter(recent => !current.some(c => extUriBiasedIgnorePathCase.isEqual(location(c), location(recent))));
			if (added.length) {
				await this.workspaces.addRecentlyOpened([...current, ...added]);
			}
			result.recents = added.length;
		}

		// Extensions last, as downloading them can take minutes; themes wait for them.
		if (parts.has(ImportPart.Extensions) && setup.extensions.length) {
			report(setup.extensions.length === 1
				? localize('idra.import.progress.extension', "Installing 1 extension from Open VSX")
				: localize('idra.import.progress.extensions', "Installing {0} extensions from Open VSX", setup.extensions.length));
			await this.installExtensions(setup.extensions, result);
		}

		if (parts.has(ImportPart.Settings)) {
			await this.importThemes(setup, result, result.installed > 0);
		}
		return result;
	}

	private async installExtensions(ids: string[], result: ImportReport): Promise<void> {
		const installed = new Set((await this.extensions.getInstalled()).map(e => e.identifier.id.toLowerCase()));
		const wanted = ids.filter(id => !installed.has(id));
		result.alreadyInstalled = ids.length - wanted.length;
		if (!wanted.length) {
			return;
		}
		if (!this.gallery.isEnabled()) {
			result.missing.push(...wanted);
			return;
		}
		try {
			const found = await this.gallery.getExtensions(wanted.map(id => ({ id })), CancellationToken.None);
			const foundIds = new Set(found.map(e => e.identifier.id.toLowerCase()));
			result.missing.push(...wanted.filter(id => !foundIds.has(id)));
			const results = await this.extensions.installGalleryExtensions(found.map(extension => ({ extension, options: {} })));
			for (const r of results) {
				if (r.error) {
					result.missing.push(r.identifier.id.toLowerCase());
				} else {
					result.installed++;
				}
			}
		} catch {
			// Offline, or the gallery is down: say which didn't come over.
			result.missing.push(...wanted.filter(id => !result.missing.includes(id)));
		}
	}

	private async importThemes(setup: EditorSetup, result: ImportReport, justInstalled: boolean): Promise<void> {
		const profile = this.profileService.currentProfile;
		const current = await this.readJson(profile.settingsResource);
		const existing = new Set(current && typeof current === 'object' && !Array.isArray(current) ? Object.keys(current) : []);
		const wanted = THEME_SETTINGS.filter(t => typeof setup.settings[t.key] === 'string' && !existing.has(t.key));
		if (!wanted.length) {
			return;
		}
		const available = async () => {
			const [color, file, product] = await Promise.all([this.themes.getColorThemes(), this.themes.getFileIconThemes(), this.themes.getProductIconThemes()]);
			return {
				color: new Set(color.map(t => t.settingsId)),
				file: new Set(file.map(t => t.settingsId)),
				product: new Set(product.map(t => t.settingsId)),
			};
		};
		const has = (themes: Awaited<ReturnType<typeof available>>, t: typeof wanted[number]) => themes[t.kind].has(setup.settings[t.key] as string);
		let themes = await available();
		// New extensions register their themes a moment after installing.
		for (let i = 0; justInstalled && i < 20 && wanted.some(t => !has(themes, t)); i++) {
			await new Promise(resolve => setTimeout(resolve, 500));
			themes = await available();
		}
		const values: IJSONValue[] = [];
		for (const t of wanted) {
			if (has(themes, t)) {
				values.push({ path: [t.key], value: setup.settings[t.key] });
				result.settings++;
			} else if (t.key === 'workbench.colorTheme' || t.key === 'workbench.iconTheme') {
				result.missingThemes.push(setup.settings[t.key] as string);
			}
		}
		if (values.length) {
			await this.jsonEditing.write(profile.settingsResource, values, true);
		}
	}
}

// --- running it ----------------------------------------------------------------------------------

function summary(setup: EditorSetup, r: ImportReport): string {
	const done = counts(r.settings, r.keybindings, r.snippets, r.installed, r.recents);
	let message = done
		? localize('idra.import.done', "Imported from {0}: {1}.", setup.editor.name, done)
		: localize('idra.import.nothing', "Nothing new to import from {0}; Idra already has it.", setup.editor.name);
	if (r.keptSettings) {
		message += ' ' + (r.keptSettings === 1
			? localize('idra.import.keptOne', "Kept 1 setting you had already set in Idra.")
			: localize('idra.import.kept', "Kept {0} settings you had already set in Idra.", r.keptSettings));
	}
	if (r.missing.length) {
		const shown = r.missing.slice(0, 5).join(', ');
		message += ' ' + (r.missing.length > 5
			? localize('idra.import.missingMany', "{0} extensions aren't on Open VSX or didn't install: {1} and {2} more.", r.missing.length, shown, r.missing.length - 5)
			: localize('idra.import.missing', "Not on Open VSX or didn't install: {0}.", shown));
	}
	if (r.missingThemes.length) {
		message += ' ' + localize('idra.import.missingThemes', "Left out {0}, which Idra doesn't have.", r.missingThemes.join(', '));
	}
	return message;
}

export async function runEditorImport(accessor: ServicesAccessor, setup: EditorSetup, parts: ReadonlySet<ImportPart> = new Set(ALL_PARTS)): Promise<ImportReport | undefined> {
	const importer = accessor.get(IInstantiationService).createInstance(EditorImporter);
	const progressService = accessor.get(IProgressService);
	const notifications = accessor.get(INotificationService);
	try {
		const result = await progressService.withProgress(
			{ location: ProgressLocation.Notification, title: localize('idra.import.progress', "Importing from {0}", setup.editor.name) },
			progress => importer.import(setup, parts, message => progress.report({ message })),
		);
		notifications.notify({ severity: result.missing.length || result.missingThemes.length ? Severity.Warning : Severity.Info, message: summary(setup, result) });
		return result;
	} catch (error) {
		notifications.error(localize('idra.import.failed', "Couldn't import from {0}: {1}", setup.editor.name, error instanceof Error ? error.message : String(error)));
		return undefined;
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.importFromEditor,
			title: localize2('idra.importFromEditor', "Import Settings from VS Code or Cursor..."),
			category: localize2('hydra.category', "Idra"),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const instantiation = accessor.get(IInstantiationService);
		const quickInput = accessor.get(IQuickInputService);
		const notifications = accessor.get(INotificationService);
		const setups = await instantiation.createInstance(EditorImporter).detect();
		if (!setups.length) {
			notifications.info(localize('idra.import.none', "Didn't find settings from VS Code, Cursor, VSCodium or Windsurf on this computer."));
			return;
		}

		let setup = setups[0];
		if (setups.length > 1) {
			const picked = await quickInput.pick(setups.map((s): IQuickPickItem & { setup: EditorSetup } => ({ label: s.editor.name, description: describeSetup(s), detail: s.userFolder.fsPath, setup: s })), {
				placeHolder: localize('idra.import.pickEditor', "Import from which editor?"),
			});
			if (!picked) {
				return;
			}
			setup = picked.setup;
		}

		const items: (IQuickPickItem & { part: ImportPart })[] = [];
		const settings = Object.keys(setup.settings).length;
		if (settings) { items.push({ part: ImportPart.Settings, label: localize('idra.import.part.settings', "Settings"), description: localize('idra.import.part.settingsCount', "{0}, except ones you've set in Idra", settings), picked: true }); }
		if (setup.keybindings.length) { items.push({ part: ImportPart.Keybindings, label: localize('idra.import.part.keybindings', "Keybindings"), description: String(setup.keybindings.length), picked: true }); }
		if (setup.snippets.length) { items.push({ part: ImportPart.Snippets, label: localize('idra.import.part.snippets', "Snippets"), description: localize('idra.import.part.snippetsCount', "{0} files", setup.snippets.length), picked: true }); }
		if (setup.extensions.length) { items.push({ part: ImportPart.Extensions, label: localize('idra.import.part.extensions', "Extensions"), description: localize('idra.import.part.extensionsCount', "{0}, from Open VSX", setup.extensions.length), picked: true }); }
		if (setup.recents.length) { items.push({ part: ImportPart.Recents, label: localize('idra.import.part.recents', "Recent Projects"), description: localize('idra.import.part.recentsCount', "{0}, for File > Open Recent", setup.recents.length), picked: true }); }
		const parts = await quickInput.pick(items, { canPickMany: true, placeHolder: localize('idra.import.pickParts', "What to bring over from {0}", setup.editor.name) });
		if (!parts?.length) {
			return;
		}
		await instantiation.invokeFunction(runEditorImport, setup, new Set(parts.map(p => p.part)));
	}
});

// --- first run -----------------------------------------------------------------------------------

const OFFERED_KEY = 'idra.editorImport.offered';

/** Once per profile, offers to bring over the most recently used editor's setup. */
class EditorImportOffer extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.idraEditorImportOffer';

	constructor(
		@IStorageService storage: IStorageService,
		@IInstantiationService instantiation: IInstantiationService,
		@INotificationService notifications: INotificationService,
		@ICommandService commands: ICommandService,
	) {
		super();
		if (storage.getBoolean(OFFERED_KEY, StorageScope.PROFILE, false)) {
			return;
		}
		instantiation.createInstance(EditorImporter).detect().then(setups => {
			storage.store(OFFERED_KEY, true, StorageScope.PROFILE, StorageTarget.MACHINE);
			const setup = setups[0];
			if (!setup) {
				return;
			}
			notifications.prompt(
				Severity.Info,
				localize('idra.import.offer', "Bring your setup over from {0}? Idra can import your {1}.", setup.editor.name, describeSetup(setup)),
				[
					{ label: localize('idra.import.offer.yes', "Import from {0}", setup.editor.name), run: () => instantiation.invokeFunction(runEditorImport, setup) },
					{ label: localize('idra.import.offer.choose', "Choose What to Import..."), run: () => commands.executeCommand(HydraCommands.importFromEditor) },
				],
				{ sticky: true },
			);
		}, () => { /* nothing to offer */ });
	}
}

registerWorkbenchContribution2(EditorImportOffer.ID, EditorImportOffer, WorkbenchPhase.Eventually);
