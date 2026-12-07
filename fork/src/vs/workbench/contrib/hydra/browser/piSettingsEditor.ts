/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import './media/piSettings.css';
import { $, addDisposableListener, append, clearNode, Dimension, EventType } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IPiHostService, LoginEvent, LoginEventMessage, ModelInfo, ModelRef, PackageEventMessage, PackageInfo, PackageScope, PackageSearchResult, ProviderInfo } from '../../../../platform/hydra/common/piHost.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { HydraCommands, HydraSettings } from './hydra.js';
import { parseModelSetting } from './modelSetting.js';
import { PERMISSION_MODES, permissionModeInfo } from './permissionModes.js';
import { PiSettingsEditorInput } from './piSettingsEditorInput.js';

type ButtonKind = 'primary' | 'secondary' | 'quiet';

/** A feature's model setting, as a row on the page. */
interface ModelRow {
	setting: HydraSettings;
	label: string;
	/** What an empty setting means, given the agent model. */
	unset(agent: string | undefined): string;
	/** The quick pick entry that empties the setting. */
	unsetPick: string;
	placeholder: string;
	description(ref: ModelRef | undefined): string;
}

/** Models whose provider has a fill-in-the-middle endpoint (see the Pi Host's fim.ts). */
function hasFimEndpoint(model: Pick<ModelInfo, 'provider' | 'id'>): boolean {
	return (model.provider === 'mistral' && /codestral/.test(model.id)) || model.provider === 'deepseek';
}

const MODEL_ROWS: ModelRow[] = [
	{
		setting: HydraSettings.model,
		label: localize('hydra.ps.agentModel', "Agent"),
		unset: () => localize('hydra.ps.piDefault', "pi's default"),
		unsetPick: '',
		placeholder: '',
		description: () => localize('hydra.ps.agentModelDesc', "New agents start on this model. You can switch any agent from its composer."),
	},
	{
		setting: HydraSettings.inlineEditModel,
		label: localize('hydra.ps.inlineEditModel', "Inline edit (Cmd+K)"),
		unset: agent => agent ? localize('hydra.ps.sameAs', "same as the agent: {0}", agent) : localize('hydra.ps.sameAsAgent', "same as the agent"),
		unsetPick: localize('hydra.ps.useAgent', "Same as the agent"),
		placeholder: localize('hydra.ps.pickInlineEdit', "Model for Cmd+K edits: a fast one feels best"),
		description: () => localize('hydra.ps.inlineEditDesc', "Rewrites the selected lines from your instruction."),
	},
	{
		setting: HydraSettings.autocompleteModel,
		label: localize('hydra.ps.autocompleteModel', "Autocomplete"),
		unset: () => localize('hydra.ps.off', "off"),
		unsetPick: localize('hydra.ps.turnOff', "Off"),
		placeholder: localize('hydra.ps.pickAutocomplete', "Model for autocomplete: runs on most pauses in typing, so pick a fast, cheap one"),
		description: ref => ref && hasFimEndpoint(ref)
			? localize('hydra.ps.autocompleteFim', "Fills in at the cursor through its fill-in-the-middle endpoint.")
			: ref
				? localize('hydra.ps.autocompleteChat', "Predicts your next edit from your recent ones. Codestral is faster for plain completions.")
				: localize('hydra.ps.autocompleteOff', "Pick a model to get suggestions while you type. Codestral (Mistral) is the fastest."),
	},
	{
		setting: HydraSettings.reviewModel,
		label: localize('hydra.ps.reviewModel', "Auto mode reviewer"),
		unset: agent => agent ? localize('hydra.ps.sameAs', "same as the agent: {0}", agent) : localize('hydra.ps.sameAsAgent', "same as the agent"),
		unsetPick: localize('hydra.ps.useAgent', "Same as the agent"),
		placeholder: localize('hydra.ps.pickReviewModel', "Model that reviews shell commands in Auto mode: a fast, careful one"),
		description: () => localize('hydra.ps.reviewModelDesc', "In Auto mode, decides which shell commands run without asking. Anything it is unsure about still asks you."),
	},
];

const MODEL_SETTINGS = MODEL_ROWS.map(r => r.setting);
const BEHAVIOR_SETTINGS = [HydraSettings.autocompleteEnabled, HydraSettings.includeEditorContext, HydraSettings.persistSessions, HydraSettings.permissionMode, HydraSettings.allowedCommands, HydraSettings.autocompleteDelay, HydraSettings.worktree, HydraSettings.spendLimitPerAgent, HydraSettings.spendLimitPerDay];

/** A subscription login in progress, shown as a panel under its provider's row. */
interface LoginState {
	provider: string;
	name: string;
	/** Unknown until startLogin answers; events may arrive first. */
	loginId?: string;
	/** The latest step worth showing (auth, progress or error). */
	step?: LoginEvent;
	/** The auth step stays visible while later progress arrives. */
	auth?: Extract<LoginEvent, { type: 'auth' }>;
	pasted: string;
}

/**
 * One page for what the pi CLI would otherwise configure: provider keys, the
 * default model, and pi packages. Everything it changes is pi's own state
 * (~/.pi/agent), except keys added here, which stay in the OS keychain.
 */
export class PiSettingsEditor extends EditorPane {

	static readonly ID = 'workbench.editor.hydraPiSettings';

	private root!: HTMLElement;
	private meta!: HTMLElement;
	private providersEl!: HTMLElement;
	private modelEl!: HTMLElement;
	private behaviorEl!: HTMLElement;
	private packagesEl!: HTMLElement;
	private resultsEl!: HTMLElement;
	private progressEl!: HTMLElement;
	private installInput!: HTMLInputElement;
	private scopeSelect!: HTMLSelectElement;
	private searchInput!: HTMLInputElement;

	private readonly providersStore = this._register(new DisposableStore());
	private readonly packagesStore = this._register(new DisposableStore());
	private readonly resultsStore = this._register(new DisposableStore());
	private readonly modelStore = this._register(new DisposableStore());
	private readonly behaviorStore = this._register(new DisposableStore());
	private readonly metaStore = this._register(new DisposableStore());

	private providers: ProviderInfo[] = [];
	private providerFilter = '';
	private showAllProviders = false;
	private packages: PackageInfo[] = [];
	private results: PackageSearchResult[] | undefined;
	private agentDir: string | undefined;
	private busy = false;
	private searchSeq = 0;
	private login: LoginState | undefined;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IPiHostService private readonly piHost: IPiHostService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@ICommandService private readonly commands: ICommandService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IEditorService private readonly editors: IEditorService,
		@IOpenerService private readonly opener: IOpenerService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@INativeHostService private readonly nativeHost: INativeHostService,
	) {
		super(PiSettingsEditor.ID, group, telemetryService, themeService, storageService);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.root = append(parent, $('.hydra-pi-settings'));
		this.root.tabIndex = -1;
		const page = append(this.root, $('.hps-page'));

		// Header
		const header = append(page, $('header.hps-header'));
		append(header, $('h1.hps-title', undefined, localize('hydra.ps.title', "Idra settings")));
		append(header, $('p.hps-lede', undefined, localize('hydra.ps.lede', "Which models Idra uses where, and the providers, keys and packages behind them. Providers and packages are pi's own: the pi CLI reads the same files, so what you change there applies here too.")));
		this.meta = append(header, $('.hps-meta'));

		// Models
		const models = this.section(page, localize('hydra.ps.models', "Models"),
			localize('hydra.ps.modelsDesc', "Each feature can use its own model. Only models from providers with a key or login are offered."));
		this.modelEl = append(models, $('.hps-rows'));

		// Behavior
		const behavior = this.section(page, localize('hydra.ps.behavior', "Behavior"),
			localize('hydra.ps.behaviorDesc', "Stored in Idra's settings, like the models above."));
		this.behaviorEl = append(behavior, $('.hps-rows'));
		this._register(this.configuration.onDidChangeConfiguration(e => {
			if (MODEL_SETTINGS.some(key => e.affectsConfiguration(key))) {
				this.renderModel();
			}
			if (BEHAVIOR_SETTINGS.some(key => e.affectsConfiguration(key))) {
				this.renderBehavior();
			}
		}));

		// Providers
		const providers = this.section(page, localize('hydra.ps.providers', "Providers"),
			localize('hydra.ps.providersDesc', "Keys you add here go to the OS keychain and to pi's ~/.pi/agent/auth.json, so subagents and the pi CLI can use them too. Logins from pi's /login command and environment variables are picked up as well."));
		const filter = append(providers, $<HTMLInputElement>('input.hps-input.hps-filter', {
			type: 'search',
			placeholder: localize('hydra.ps.filter', "Filter providers"),
			'aria-label': localize('hydra.ps.filter', "Filter providers"),
		}));
		this._register(addDisposableListener(filter, EventType.INPUT, () => {
			this.providerFilter = filter.value.trim().toLowerCase();
			this.renderProviders();
		}));
		this.providersEl = append(providers, $('.hps-rows'));

		// Packages
		const packages = this.section(page, localize('hydra.ps.packages', "Packages"),
			localize('hydra.ps.packagesDesc', "Pi packages bring extensions, skills, prompts and themes. New agents load them; agents already running keep what they started with."));

		const install = append(packages, $('.hps-install'));
		this.installInput = append(install, $<HTMLInputElement>('input.hps-input.hps-mono', {
			type: 'text',
			spellcheck: 'false',
			placeholder: localize('hydra.ps.installPlaceholder', "npm:package-name, a git URL, or a local path"),
			'aria-label': localize('hydra.ps.installLabel', "Package to install"),
		}));
		this.scopeSelect = append(install, $<HTMLSelectElement>('select.hps-select', { 'aria-label': localize('hydra.ps.scope', "Where to install") }));
		append(this.scopeSelect, $<HTMLOptionElement>('option', { value: 'user' }, localize('hydra.ps.scopeUser', "For all projects")));
		append(this.scopeSelect, $<HTMLOptionElement>('option', { value: 'project' }, localize('hydra.ps.scopeProject', "This workspace only")));
		const installButton = this.button(install, localize('hydra.ps.install', "Install"), 'primary', this._store, () => this.install(this.installInput.value, this.scope()));
		installButton.classList.add('hps-requires-idle');
		this._register(addDisposableListener(this.installInput, EventType.KEY_DOWN, e => {
			if (new StandardKeyboardEvent(e).keyCode === KeyCode.Enter) {
				void this.install(this.installInput.value, this.scope());
			}
		}));
		this.progressEl = append(packages, $('.hps-progress', { role: 'status', 'aria-live': 'polite' }));
		this.packagesEl = append(packages, $('.hps-rows'));

		const find = append(packages, $('.hps-subsection'));
		const findHead = append(find, $('.hps-subhead'));
		append(findHead, $('h3.hps-h3', undefined, localize('hydra.ps.find', "Find packages")));
		const gallery = append(findHead, $<HTMLAnchorElement>('a.hps-link', { href: '#' }, localize('hydra.ps.gallery', "Browse pi.dev/packages")));
		this._register(addDisposableListener(gallery, EventType.CLICK, e => {
			e.preventDefault();
			void this.opener.open(URI.parse('https://pi.dev/packages'), { openExternal: true });
		}));
		this.searchInput = append(find, $<HTMLInputElement>('input.hps-input.hps-filter', {
			type: 'search',
			placeholder: localize('hydra.ps.search', "Search npm for pi packages"),
			'aria-label': localize('hydra.ps.search', "Search npm for pi packages"),
		}));
		let searchTimer: ReturnType<typeof setTimeout> | undefined;
		this._register(addDisposableListener(this.searchInput, EventType.INPUT, () => {
			clearTimeout(searchTimer);
			searchTimer = setTimeout(() => void this.search(), 300);
		}));
		this._register({ dispose: () => clearTimeout(searchTimer) });
		this.resultsEl = append(find, $('.hps-rows'));

		this._register(this.piHost.onEvent(e => {
			if (e.event === 'package') {
				this.onPackageProgress(e);
			} else if (e.event === 'login') {
				void this.onLoginEvent(e);
			}
		}));
		this._register(this.piHost.onDidStart(() => void this.refresh()));
		this._register({ dispose: () => this.cancelLogin() });
	}

	override async setInput(input: PiSettingsEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.renderModel();
		this.renderBehavior();
		await this.refresh();
		if (this.results === undefined) {
			void this.search();
		}
	}

	override layout(dimension: Dimension): void {
		this.root.style.height = `${dimension.height}px`;
		this.root.style.width = `${dimension.width}px`;
	}

	override focus(): void {
		super.focus();
		this.root.focus();
	}

	// --- data -----------------------------------------------------------------------------------

	private async refresh(): Promise<void> {
		const cwd = this.cwd();
		const [providers, packages, hello] = await Promise.allSettled([
			this.piHost.call('listProviders'),
			this.piHost.call('listPackages', { cwd }),
			this.piHost.call('hello'),
		]);
		if (providers.status === 'fulfilled') {
			this.providers = providers.value.providers;
		}
		if (packages.status === 'fulfilled') {
			this.packages = packages.value.packages;
			this.agentDir = packages.value.agentDir;
		}
		this.renderMeta(hello.status === 'fulfilled' ? hello.value.piVersion : undefined);
		this.renderModel(); // key warnings depend on the providers
		this.renderProviders(providers.status === 'rejected' ? String(providers.reason?.message ?? providers.reason) : undefined);
		this.renderPackages(packages.status === 'rejected' ? String(packages.reason?.message ?? packages.reason) : undefined);
		this.renderResults();
	}

	private async search(): Promise<void> {
		const seq = ++this.searchSeq;
		const query = this.searchInput.value.trim();
		clearNode(this.resultsEl);
		append(this.resultsEl, $('.hps-empty', undefined, localize('hydra.ps.searching', "Searching npm…")));
		try {
			const { results } = await this.piHost.call('searchPackages', { query: query || undefined, size: 30 });
			if (seq === this.searchSeq) {
				this.results = results;
				this.renderResults();
			}
		} catch (err) {
			if (seq === this.searchSeq) {
				this.results = [];
				this.renderResults(err instanceof Error ? err.message : String(err));
			}
		}
	}

	private cwd(): string | undefined {
		const folder = this.workspace.getWorkspace().folders[0];
		return folder?.uri.scheme === Schemas.file ? folder.uri.fsPath : undefined;
	}

	private scope(): PackageScope {
		return this.scopeSelect.value === 'project' ? 'project' : 'user';
	}

	// --- actions --------------------------------------------------------------------------------

	private async setKey(provider: ProviderInfo): Promise<void> {
		const apiKey = await this.quickInput.input({
			password: true,
			ignoreFocusLost: true,
			title: localize('hydra.ps.keyTitle', "API key for {0}", provider.name),
			prompt: localize('hydra.ps.keyPrompt', "Stored in the OS keychain and in pi's auth.json, so the pi CLI can use it too."),
		});
		if (!apiKey?.trim()) {
			return;
		}
		await this.piHost.setApiKey(provider.provider, apiKey.trim());
		await this.refresh();
	}

	private async removeKey(provider: ProviderInfo): Promise<void> {
		const { confirmed } = await this.dialogs.confirm({
			message: localize('hydra.ps.removeKeyQ', "Remove the {0} key?", provider.name),
			detail: localize('hydra.ps.removeKeyDetail', "It is deleted from the OS keychain and from pi's auth.json, so the pi CLI loses it too. Agents that use {0} stop working until you add a key again.", provider.name),
			primaryButton: localize('hydra.ps.removeKeyOk', "Remove key"),
		});
		if (confirmed) {
			await this.piHost.setApiKey(provider.provider, undefined);
			await this.refresh();
		}
	}

	private async signOut(provider: ProviderInfo): Promise<void> {
		const { confirmed } = await this.dialogs.confirm({
			message: localize('hydra.ps.signOutQ', "Sign out of {0} in pi?", provider.name),
			detail: localize('hydra.ps.signOutDetail', "This removes the login from ~/.pi/agent/auth.json, so the pi CLI is signed out too."),
			primaryButton: localize('hydra.ps.signOutOk', "Sign out"),
		});
		if (confirmed) {
			await this.piHost.call('removePiLogin', { provider: provider.provider });
			await this.refresh();
		}
	}

	private async signIn(provider: ProviderInfo): Promise<void> {
		this.cancelLogin();
		const login: LoginState = { provider: provider.provider, name: provider.login ?? provider.name, pasted: '' };
		this.login = login;
		this.renderProviders();
		try {
			const { loginId } = await this.piHost.call('startLogin', { provider: provider.provider });
			login.loginId ??= loginId;
		} catch (err) {
			if (this.login === login) {
				login.step = { type: 'error', message: err instanceof Error ? err.message : String(err) };
				this.renderProviders();
			}
		}
	}

	private cancelLogin(): void {
		const login = this.login;
		this.login = undefined;
		if (login?.loginId && login.step?.type !== 'error') {
			this.piHost.call('cancelLogin', { loginId: login.loginId }).catch(() => { /* host gone: nothing to cancel */ });
		}
	}

	private async onLoginEvent(e: LoginEventMessage): Promise<void> {
		const login = this.login;
		if (!login || login.provider !== e.provider || (login.loginId && login.loginId !== e.loginId)) {
			return;
		}
		login.loginId = e.loginId;
		const step = e.data;
		switch (step.type) {
			case 'auth':
				login.auth = step;
				login.step = step;
				void this.openLoginPage(step.url);
				break;
			case 'progress':
				login.step = step;
				break;
			case 'prompt': {
				const value = await this.quickInput.input({
					ignoreFocusLost: true,
					title: localize('hydra.ps.loginTitle', "Sign in to {0}", login.name),
					prompt: step.message,
					placeHolder: step.placeholder,
					validateInput: async v => step.allowEmpty || v.trim() ? undefined : localize('hydra.ps.loginRequired', "Enter a value, or press Escape to cancel."),
				});
				await this.answerLogin(login, step.promptId, value ?? null);
				return;
			}
			case 'select': {
				const pick = await this.quickInput.pick(step.options.map(o => ({ id: o.id, label: o.label })), {
					ignoreFocusLost: true,
					title: localize('hydra.ps.loginTitle', "Sign in to {0}", login.name),
					placeHolder: step.message,
				});
				await this.answerLogin(login, step.promptId, pick?.id ?? null);
				return;
			}
			case 'done':
				this.login = undefined;
				await this.refresh();
				return;
			case 'cancelled':
				if (this.login === login) {
					this.login = undefined;
				}
				break;
			case 'error':
				login.step = step;
				break;
		}
		this.renderProviders();
	}

	/**
	 * The user asked to sign in, so skip the trusted-domain prompt, and hand the
	 * URL over verbatim: re-encoding its query would break the OAuth parameters.
	 */
	private openLoginPage(url: string): Promise<boolean> {
		return this.nativeHost.openExternal(url);
	}

	private async answerLogin(login: LoginState, promptId: string, value: string | null): Promise<void> {
		if (!login.loginId) {
			return;
		}
		try {
			await this.piHost.call('answerLogin', { loginId: login.loginId, promptId, value });
		} catch (err) {
			if (this.login === login) {
				login.step = { type: 'error', message: err instanceof Error ? err.message : String(err) };
				this.renderProviders();
			}
		}
	}

	private async install(source: string, scope: PackageScope): Promise<void> {
		source = source.trim();
		if (!source || this.busy) {
			return;
		}
		if (scope === 'project' && !this.cwd()) {
			this.showProgress(localize('hydra.ps.noWorkspace', "Open a folder to install a package for one workspace."), true);
			return;
		}
		await this.runPackageAction(localize('hydra.ps.installing', "Installing {0}…", source), async () => {
			await this.piHost.call('installPackage', { source, scope, cwd: this.cwd() });
			this.installInput.value = '';
			return localize('hydra.ps.installed', "Installed {0}. New agents will load it.", source);
		});
	}

	private async remove(pkg: PackageInfo): Promise<void> {
		const { confirmed } = await this.dialogs.confirm({
			message: localize('hydra.ps.removeQ', "Remove {0}?", pkg.source),
			detail: pkg.scope === 'user'
				? localize('hydra.ps.removeUser', "It is removed for every project, in Idra and in the pi CLI.")
				: localize('hydra.ps.removeProject', "It is removed from this workspace's .pi/settings.json."),
			primaryButton: localize('hydra.ps.removeOk', "Remove"),
		});
		if (!confirmed) {
			return;
		}
		await this.runPackageAction(localize('hydra.ps.removing', "Removing {0}…", pkg.source), async () => {
			const { removed } = await this.piHost.call('removePackage', { source: pkg.source, scope: pkg.scope, cwd: this.cwd() });
			return removed
				? localize('hydra.ps.removed', "Removed {0}.", pkg.source)
				: localize('hydra.ps.notRemoved', "{0} was not in settings.json any more.", pkg.source);
		});
	}

	private async update(pkg?: PackageInfo): Promise<void> {
		await this.runPackageAction(
			pkg ? localize('hydra.ps.updatingOne', "Updating {0}…", pkg.source) : localize('hydra.ps.updatingAll', "Updating all packages…"),
			async () => {
				await this.piHost.call('updatePackages', { source: pkg?.source, cwd: this.cwd() });
				return pkg ? localize('hydra.ps.updatedOne', "{0} is up to date.", pkg.source) : localize('hydra.ps.updatedAll', "All packages are up to date.");
			});
	}

	private async runPackageAction(start: string, action: () => Promise<string>): Promise<void> {
		if (this.busy) {
			return;
		}
		this.setBusy(true);
		this.showProgress(start);
		try {
			this.showProgress(await action());
		} catch (err) {
			this.showProgress(err instanceof Error ? err.message : String(err), true);
		} finally {
			this.setBusy(false);
			await this.refresh();
		}
	}

	private onPackageProgress({ data }: PackageEventMessage): void {
		if (data.message && this.busy) {
			this.showProgress(data.message, data.type === 'error');
		}
	}

	private openSettingsFile(): void {
		if (this.agentDir) {
			void this.editors.openEditor({ resource: joinPath(URI.file(this.agentDir), 'settings.json'), options: { pinned: true } });
		}
	}

	// --- rendering ------------------------------------------------------------------------------

	private renderMeta(piVersion: string | undefined): void {
		this.metaStore.clear();
		clearNode(this.meta);
		if (piVersion) {
			append(this.meta, $('span', undefined, localize('hydra.ps.version', "pi {0}", piVersion)));
		}
		if (this.agentDir) {
			append(this.meta, $('span.hps-mono', undefined, this.agentDir));
			const open = append(this.meta, $<HTMLAnchorElement>('a.hps-link', { href: '#' }, localize('hydra.ps.openSettings', "Open settings.json")));
			this.metaStore.add(addDisposableListener(open, EventType.CLICK, e => {
				e.preventDefault();
				this.openSettingsFile();
			}));
		}
	}

	private renderProviders(error?: string): void {
		this.providersStore.clear();
		clearNode(this.providersEl);
		if (error) {
			append(this.providersEl, $('.hps-empty.hps-error', undefined, error));
			return;
		}

		const configured = (p: ProviderInfo) => p.auth !== 'none';
		const sorted = [...this.providers].sort((a, b) => Number(configured(b)) - Number(configured(a)) || a.name.localeCompare(b.name));
		const matching = sorted.filter(p => !this.providerFilter || p.name.toLowerCase().includes(this.providerFilter) || p.provider.includes(this.providerFilter));
		// Collapse to the providers that work, unless none do yet.
		const collapse = !this.providerFilter && !this.showAllProviders && matching.some(configured);
		const visible = collapse ? matching.filter(configured) : matching;
		const hidden = matching.length - visible.length;

		if (matching.length === 0) {
			append(this.providersEl, $('.hps-empty', undefined, localize('hydra.ps.noProviders', "No provider matches.")));
		}

		for (const provider of visible) {
			const row = append(this.providersEl, $('.hps-row', { 'data-provider': provider.provider }));
			const main = append(row, $('.hps-main'));
			const title = append(main, $('.hps-name'));
			append(title, $('span', undefined, provider.name));
			if (provider.name.toLowerCase() !== provider.provider) {
				append(title, $('span.hps-id.hps-mono', undefined, provider.provider));
			}
			append(main, $('.hps-sub', undefined, this.describeAuth(provider)));

			append(row, $('.hps-count', undefined, provider.models === 1
				? localize('hydra.ps.oneModel', "1 model")
				: localize('hydra.ps.modelCount', "{0} models", provider.models)));

			const actions = append(row, $('.hps-actions'));
			const subscribed = provider.auth === 'pi' && provider.detail === 'subscription';
			if (provider.login && this.login?.provider !== provider.provider) {
				this.button(actions, subscribed ? localize('hydra.ps.signInAgain', "Sign in again") : localize('hydra.ps.signIn', "Sign in"),
					provider.auth === 'none' ? 'primary' : 'secondary', this.providersStore, () => this.signIn(provider));
			}
			if (subscribed) {
				this.button(actions, localize('hydra.ps.signOut', "Sign out"), 'quiet', this.providersStore, () => this.signOut(provider));
			} else if (provider.auth === 'hydra') {
				this.button(actions, localize('hydra.ps.replaceKey', "Replace key"), 'secondary', this.providersStore, () => this.setKey(provider));
				this.button(actions, localize('hydra.ps.removeKey', "Remove"), 'quiet', this.providersStore, () => this.removeKey(provider));
			} else {
				this.button(actions, localize('hydra.ps.addKey', "Add key"), provider.auth === 'none' && !provider.login ? 'primary' : 'secondary', this.providersStore, () => this.setKey(provider));
				if (provider.auth === 'pi') {
					this.button(actions, localize('hydra.ps.signOut', "Sign out"), 'quiet', this.providersStore, () => this.signOut(provider));
				}
			}
			row.classList.toggle('hps-off', provider.auth === 'none');
			if (this.login?.provider === provider.provider) {
				this.renderLogin(this.login);
			}
		}

		if (collapse && hidden > 0) {
			this.button(this.providersEl, localize('hydra.ps.showMore', "Show {0} more providers", hidden), 'quiet', this.providersStore, () => {
				this.showAllProviders = true;
				this.renderProviders();
			}).classList.add('hps-more');
		} else if (!this.providerFilter && this.showAllProviders && matching.some(configured)) {
			this.button(this.providersEl, localize('hydra.ps.showFewer', "Show only providers with a key"), 'quiet', this.providersStore, () => {
				this.showAllProviders = false;
				this.renderProviders();
			}).classList.add('hps-more');
		}
	}

	private renderLogin(login: LoginState): void {
		const panel = append(this.providersEl, $('.hps-login', { role: 'group', 'aria-label': localize('hydra.ps.loginLabel', "Sign in to {0}", login.name) }));
		const status = append(panel, $('.hps-login-status', { role: 'status', 'aria-live': 'polite' }));
		const step = login.step;
		const auth = login.auth;

		if (step?.type === 'error') {
			status.classList.add('hps-error');
			status.textContent = localize('hydra.ps.loginFailed', "Sign-in failed: {0}", step.message);
		} else if (step?.type === 'progress') {
			status.textContent = step.message;
		} else if (auth) {
			status.textContent = localize('hydra.ps.loginBrowser', "Finish signing in to {0} in your browser.", login.name);
		} else {
			status.textContent = localize('hydra.ps.loginStarting', "Starting sign-in…");
		}

		if (auth && step?.type !== 'error') {
			// Device flows (GitHub Copilot) show a code to type on the page.
			const code = auth.instructions?.match(/code:\s*(\S+)/i)?.[1];
			if (code) {
				const codeRow = append(panel, $('.hps-login-code'));
				append(codeRow, $('span', undefined, localize('hydra.ps.loginCode', "Enter this code on the page:")));
				append(codeRow, $('span.hps-mono.hps-code', undefined, code));
				this.button(codeRow, localize('hydra.ps.copyCode', "Copy code"), 'quiet', this.providersStore, () => this.clipboard.writeText(code));
			}

			const links = append(panel, $('.hps-login-links'));
			const reopen = append(links, $<HTMLAnchorElement>('a.hps-link', { href: '#' }, localize('hydra.ps.loginReopen', "Open the sign-in page again")));
			this.providersStore.add(addDisposableListener(reopen, EventType.CLICK, e => {
				e.preventDefault();
				void this.openLoginPage(auth.url);
			}));
			const copy = append(links, $<HTMLAnchorElement>('a.hps-link', { href: '#' }, localize('hydra.ps.loginCopy', "Copy link")));
			this.providersStore.add(addDisposableListener(copy, EventType.CLICK, e => {
				e.preventDefault();
				void this.clipboard.writeText(auth.url);
			}));

			const promptId = auth.promptId;
			if (promptId && step?.type !== 'progress') {
				append(panel, $('.hps-login-hint', undefined, localize('hydra.ps.loginPasteHint', "Signing in on another device? Paste the code or the final redirect URL here.")));
				const paste = append(panel, $('.hps-install'));
				const input = append(paste, $<HTMLInputElement>('input.hps-input.hps-mono', {
					type: 'text',
					spellcheck: 'false',
					placeholder: localize('hydra.ps.loginPaste', "Code or redirect URL"),
					'aria-label': localize('hydra.ps.loginPaste', "Code or redirect URL"),
				}));
				input.value = login.pasted;
				const submit = () => {
					const value = input.value.trim();
					if (value) {
						login.auth = { ...auth, promptId: undefined };
						login.step = { type: 'progress', message: localize('hydra.ps.loginChecking', "Checking the code…") };
						this.renderProviders();
						void this.answerLogin(login, promptId, value);
					}
				};
				this.providersStore.add(addDisposableListener(input, EventType.INPUT, () => login.pasted = input.value));
				this.providersStore.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
					if (new StandardKeyboardEvent(e).keyCode === KeyCode.Enter) {
						submit();
					}
				}));
				this.button(paste, localize('hydra.ps.loginContinue', "Continue"), 'secondary', this.providersStore, submit);
			}
		}

		const actions = append(panel, $('.hps-login-actions'));
		if (step?.type === 'error') {
			const provider = this.providers.find(p => p.provider === login.provider);
			if (provider) {
				this.button(actions, localize('hydra.ps.loginRetry', "Try again"), 'secondary', this.providersStore, () => this.signIn(provider));
			}
			this.button(actions, localize('hydra.ps.loginDismiss', "Dismiss"), 'quiet', this.providersStore, () => {
				this.login = undefined;
				this.renderProviders();
			});
		} else {
			this.button(actions, localize('hydra.ps.loginCancel', "Cancel sign-in"), 'quiet', this.providersStore, () => {
				this.cancelLogin();
				this.renderProviders();
			});
		}
	}

	private describeAuth(provider: ProviderInfo): string {
		switch (provider.auth) {
			case 'hydra': return localize('hydra.ps.authHydra', "Key in the OS keychain");
			case 'pi': return provider.detail === 'subscription'
				? localize('hydra.ps.authPiOauth', "Signed in with pi")
				: localize('hydra.ps.authPiKey', "Key in pi's auth.json");
			case 'environment': return localize('hydra.ps.authEnv', "From ${0}", provider.detail ?? '');
			case 'config': return localize('hydra.ps.authConfig', "From {0}", provider.detail ?? 'models.json');
			default: return provider.login
				? localize('hydra.ps.authNoneLogin', "Not signed in. Sign in with your subscription, or add an API key.")
				: localize('hydra.ps.authNone', "No key");
		}
	}

	private renderModel(): void {
		this.modelStore.clear();
		clearNode(this.modelEl);
		const agent = this.configuration.getValue<string>(HydraSettings.model);
		for (const row of MODEL_ROWS) {
			const value = this.configuration.getValue<string>(row.setting) || '';
			const el = append(this.modelEl, $('.hps-row'));
			el.dataset.setting = row.setting;
			const main = append(el, $('.hps-main'));
			const name = append(main, $('.hps-name'));
			append(name, $('span', undefined, row.label));
			append(name, $('span.hps-id.hps-mono', undefined, value || row.unset(agent)));
			const ref = parseModelSetting(value);
			// Same status as the Providers list: a key, a login or an environment variable all count.
			const missingKey = ref && this.providers.some(p => p.provider === ref.provider && p.auth === 'none');
			append(main, $('.hps-sub' + (missingKey ? '.hps-error' : ''), undefined, missingKey
				? localize('hydra.ps.noKey', "No key for {0}: add one under Providers below.", ref.provider)
				: row.description(ref)));
			const actions = append(el, $('.hps-actions'));
			this.button(actions, localize('hydra.ps.change', "Change"), 'secondary', this.modelStore, () => this.pickModel(row));
		}
	}

	/** A quick pick of the models that have a key, plus the row's "unset" choice. */
	private async pickModel(row: ModelRow): Promise<void> {
		if (row.setting === HydraSettings.model) {
			// Also switches the open agent, which this page can't reach.
			await this.commands.executeCommand(HydraCommands.selectModel);
			return;
		}
		const current = this.configuration.getValue<string>(row.setting) || '';
		const { models } = await this.piHost.call('listModels', { onlyWithKeys: true });
		type Item = IQuickPickItem & { value: string };
		const toItem = (m: ModelInfo): Item => {
			const value = `${m.provider}/${m.id}`;
			const fim = row.setting === HydraSettings.autocompleteModel && hasFimEndpoint(m);
			return {
				label: m.name || m.id,
				description: value,
				detail: fim ? localize('hydra.ps.fim', "Fill-in-the-middle: fastest for autocomplete") : undefined,
				picked: value === current,
				value,
			};
		};
		const items: (Item | IQuickPickSeparator)[] = [{ label: row.unsetPick, description: current ? undefined : localize('hydra.ps.current', "current"), value: '' }];
		const ranked = row.setting === HydraSettings.autocompleteModel ? [...models.filter(hasFimEndpoint), ...models.filter(m => !hasFimEndpoint(m))] : models;
		if (ranked.length === 0) {
			items.push({ type: 'separator', label: localize('hydra.ps.noModels', "No models yet: add a key under Providers") });
		} else {
			items.push({ type: 'separator' }, ...ranked.map(toItem));
		}
		const picked = await this.quickInput.pick(items, { placeHolder: row.placeholder, matchOnDescription: true, matchOnDetail: true });
		if (picked) {
			await this.configuration.updateValue(row.setting, picked.value, ConfigurationTarget.USER);
			if (row.setting === HydraSettings.autocompleteModel && picked.value) {
				await this.configuration.updateValue(HydraSettings.autocompleteEnabled, true, ConfigurationTarget.USER);
			}
		}
	}

	private renderBehavior(): void {
		this.behaviorStore.clear();
		clearNode(this.behaviorEl);
		const toggles: { setting: HydraSettings; label: string; description: string }[] = [
			{ setting: HydraSettings.autocompleteEnabled, label: localize('hydra.ps.autocomplete', "Autocomplete"), description: localize('hydra.ps.autocompleteDesc', "Suggestions while you type, accepted with Tab. Needs an autocomplete model.") },
			{ setting: HydraSettings.includeEditorContext, label: localize('hydra.ps.editorContext', "Send editor context"), description: localize('hydra.ps.editorContextDesc', "Tell the agent which file is open, where the cursor is and what is selected.") },
			{ setting: HydraSettings.persistSessions, label: localize('hydra.ps.persist', "Save sessions"), description: localize('hydra.ps.persistDesc', "Keep agent sessions where pi keeps them, so the pi CLI can resume them.") },
		];
		for (const toggle of toggles) {
			const el = append(this.behaviorEl, $('label.hps-row.hps-toggle'));
			el.dataset.setting = toggle.setting;
			const main = append(el, $('.hps-main'));
			append(main, $('.hps-name', undefined, toggle.label));
			append(main, $('.hps-sub', undefined, toggle.description));
			const box = append(el, $<HTMLInputElement>('input.hps-check', { type: 'checkbox' }));
			box.checked = this.configuration.getValue<boolean>(toggle.setting) !== false;
			this.behaviorStore.add(addDisposableListener(box, EventType.CHANGE, () => void this.configuration.updateValue(toggle.setting, box.checked, ConfigurationTarget.USER)));
		}
		this.renderPermissionMode();
		this.renderWorktree();
		this.renderSpendLimits();
		this.renderAllowedCommands();
		const delayRow = append(this.behaviorEl, $('.hps-row'));
		delayRow.dataset.setting = HydraSettings.autocompleteDelay;
		const main = append(delayRow, $('.hps-main'));
		append(main, $('.hps-name', undefined, localize('hydra.ps.delay', "Autocomplete delay")));
		append(main, $('.hps-sub', undefined, localize('hydra.ps.delayDesc', "Milliseconds to wait after you stop typing. Lower feels faster and costs more requests.")));
		const delay = append(delayRow, $<HTMLInputElement>('input.hps-input.hps-number', { type: 'number', min: '50', max: '2000', step: '50', 'aria-label': localize('hydra.ps.delay', "Autocomplete delay") }));
		delay.value = String(this.configuration.getValue<number>(HydraSettings.autocompleteDelay) || 300);
		this.behaviorStore.add(addDisposableListener(delay, EventType.CHANGE, () => {
			const ms = Math.min(2000, Math.max(50, Math.round(Number(delay.value)) || 300));
			delay.value = String(ms);
			void this.configuration.updateValue(HydraSettings.autocompleteDelay, ms, ConfigurationTarget.USER);
		}));
	}

	/** What the agent may do without asking; the composer switches it too (Shift+Tab). */
	private renderPermissionMode(): void {
		const current = permissionModeInfo(this.configuration.getValue(HydraSettings.permissionMode));
		const row = append(this.behaviorEl, $('.hps-row.hps-mode'));
		row.dataset.setting = HydraSettings.permissionMode;
		const main = append(row, $('.hps-main'));
		append(main, $('.hps-name', undefined, localize('hydra.ps.mode', "Permission mode")));
		append(main, $('.hps-sub', undefined, current.mode === 'auto'
			? localize('hydra.ps.modeAuto', "{0} The reviewer model is set under Models above.", current.description)
			: current.description));
		const select = append(row, $<HTMLSelectElement>('select.hps-select.hps-mode-select', { 'aria-label': localize('hydra.ps.mode', "Permission mode") }));
		for (const info of PERMISSION_MODES) {
			const option = append(select, $<HTMLOptionElement>('option', { value: info.mode }, info.label));
			option.selected = info.mode === current.mode;
		}
		this.behaviorStore.add(addDisposableListener(select, EventType.CHANGE, () => void this.configuration.updateValue(HydraSettings.permissionMode, select.value, ConfigurationTarget.USER)));
	}

	/** Whether new agents get a git worktree of their own; the composer's worktree chip changes it per agent. */
	private renderWorktree(): void {
		const value = this.configuration.getValue<string>(HydraSettings.worktree);
		const row = append(this.behaviorEl, $('.hps-row.hps-worktree'));
		row.dataset.setting = HydraSettings.worktree;
		const main = append(row, $('.hps-main'));
		append(main, $('.hps-name', undefined, localize('hydra.ps.worktree', "Own worktree")));
		append(main, $('.hps-sub', undefined, localize('hydra.ps.worktreeDesc', "Whether a new agent in a git repository works in a separate checkout on a branch hydra/<name>, so agents working at the same time don't edit the same files. The worktree chip in the composer changes it for one agent.")));
		const select = append(row, $<HTMLSelectElement>('select.hps-select', { 'aria-label': localize('hydra.ps.worktree', "Own worktree") }));
		const options: [string, string][] = [
			['off', localize('hydra.ps.worktreeOff', "Off: work in the checkout")],
			['ask', localize('hydra.ps.worktreeAsk', "Ask for each new agent")],
			['always', localize('hydra.ps.worktreeAlways', "Always")],
		];
		for (const [id, label] of options) {
			const option = append(select, $<HTMLOptionElement>('option', { value: id }, label));
			option.selected = id === (value || 'off');
		}
		this.behaviorStore.add(addDisposableListener(select, EventType.CHANGE, () => void this.configuration.updateValue(HydraSettings.worktree, select.value, ConfigurationTarget.USER)));
	}

	/** Dollar limits on what agents spend; empty or 0 is no limit. */
	private renderSpendLimits(): void {
		const limits: [HydraSettings, string, string][] = [
			[HydraSettings.spendLimitPerAgent, localize('hydra.ps.spendAgent', "Spending limit per agent"), localize('hydra.ps.spendAgentDesc', "US dollars at list prices. An agent that goes over it stops, and can be allowed the same amount again. Subscription logins don't count.")],
			[HydraSettings.spendLimitPerDay, localize('hydra.ps.spendDay', "Spending limit per day"), localize('hydra.ps.spendDayDesc', "For all agents together, including pi sessions run in a terminal. Resets at midnight.")],
		];
		for (const [setting, label, description] of limits) {
			const row = append(this.behaviorEl, $('.hps-row'));
			row.dataset.setting = setting;
			const main = append(row, $('.hps-main'));
			append(main, $('.hps-name', undefined, label));
			append(main, $('.hps-sub', undefined, description));
			const input = append(row, $<HTMLInputElement>('input.hps-input.hps-number', { type: 'number', min: '0', step: '1', placeholder: localize('hydra.ps.noLimit', "No limit"), 'aria-label': label }));
			const value = this.configuration.getValue<unknown>(setting);
			input.value = typeof value === 'number' && value > 0 ? String(value) : '';
			this.behaviorStore.add(addDisposableListener(input, EventType.CHANGE, () => {
				const dollars = Math.max(0, Math.round(Number(input.value) * 100) / 100) || 0;
				input.value = dollars ? String(dollars) : '';
				void this.configuration.updateValue(setting, dollars, ConfigurationTarget.USER);
			}));
		}
	}

	/** Commands the agent runs without asking: one chip each, removable, plus a box to add one. */
	private renderAllowedCommands(): void {
		const value = this.configuration.getValue<unknown>(HydraSettings.allowedCommands);
		const allowed = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
		const update = (next: string[]) => void this.configuration.updateValue(HydraSettings.allowedCommands, next, ConfigurationTarget.USER);
		const row = append(this.behaviorEl, $('.hps-row.hps-allowed'));
		row.dataset.setting = HydraSettings.allowedCommands;
		const main = append(row, $('.hps-main'));
		append(main, $('.hps-name', undefined, localize('hydra.ps.allowed', "Allowed commands")));
		append(main, $('.hps-sub', undefined, localize('hydra.ps.allowedDesc', "Run without asking in every mode, with any arguments. Chained, piped or redirected commands are never covered. tool:<name> covers a pi package's tool.")));
		const chips = append(main, $('.hps-chips'));
		if (allowed.length === 0) {
			append(chips, $('span.hps-sub', undefined, localize('hydra.ps.allowedNone', "None yet. \"Always allow\" on a command or tool adds it here.")));
		}
		for (const entry of allowed) {
			const chip = append(chips, $('span.hps-chip'));
			append(chip, $('code', undefined, entry));
			const remove = append(chip, $<HTMLButtonElement>('button.hps-chip-remove.codicon.codicon-close', { type: 'button', title: localize('hydra.ps.allowedRemove', "Ask before {0} again", entry), 'aria-label': localize('hydra.ps.allowedRemove', "Ask before {0} again", entry) }));
			this.behaviorStore.add(addDisposableListener(remove, EventType.CLICK, () => update(allowed.filter(e => e !== entry))));
		}
		const input = append(row, $<HTMLInputElement>('input.hps-input.hps-allowed-input', { type: 'text', placeholder: localize('hydra.ps.allowedAdd', "Add, e.g. npm test"), 'aria-label': localize('hydra.ps.allowedAddLabel', "Add an allowed command") }));
		this.behaviorStore.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
			if (e.key !== 'Enter') {
				return;
			}
			e.preventDefault();
			const entry = input.value.trim().replace(/\s+/g, ' ');
			if (entry && !allowed.includes(entry)) {
				update([...allowed, entry]);
			}
			input.value = '';
		}));
	}

	private renderPackages(error?: string): void {
		this.packagesStore.clear();
		clearNode(this.packagesEl);
		if (error) {
			append(this.packagesEl, $('.hps-empty.hps-error', undefined, error));
			return;
		}
		if (this.packages.length === 0) {
			append(this.packagesEl, $('.hps-empty', undefined, localize('hydra.ps.noPackages', "No packages yet. Install one above or pick one below.")));
			return;
		}
		for (const pkg of this.packages) {
			const row = append(this.packagesEl, $('.hps-row'));
			const main = append(row, $('.hps-main'));
			append(main, $('.hps-name.hps-mono', { title: pkg.installedPath ?? pkg.source }, pkg.source));
			const sub = [
				pkg.scope === 'user' ? localize('hydra.ps.allProjects', "All projects") : localize('hydra.ps.thisWorkspace', "This workspace"),
				pkg.installed ? undefined : localize('hydra.ps.notInstalled', "installs when the next agent starts"),
				pkg.filtered ? localize('hydra.ps.filtered', "some resources turned off in settings.json") : undefined,
			].filter(Boolean).join(' · ');
			append(main, $('.hps-sub', undefined, sub));
			const actions = append(row, $('.hps-actions'));
			this.button(actions, localize('hydra.ps.update', "Update"), 'secondary', this.packagesStore, () => this.update(pkg)).classList.add('hps-requires-idle');
			this.button(actions, localize('hydra.ps.remove', "Remove"), 'quiet', this.packagesStore, () => this.remove(pkg)).classList.add('hps-requires-idle');
		}
		if (this.packages.length > 1) {
			this.button(this.packagesEl, localize('hydra.ps.updateAll', "Update all"), 'quiet', this.packagesStore, () => this.update()).classList.add('hps-more', 'hps-requires-idle');
		}
		this.setBusy(this.busy);
	}

	private renderResults(error?: string): void {
		if (this.results === undefined) {
			return;
		}
		this.resultsStore.clear();
		clearNode(this.resultsEl);
		if (error) {
			append(this.resultsEl, $('.hps-empty.hps-error', undefined, localize('hydra.ps.searchFailed', "Couldn't reach npm: {0}", error)));
			return;
		}
		if (this.results.length === 0) {
			append(this.resultsEl, $('.hps-empty', undefined, localize('hydra.ps.noResults', "No pi packages match.")));
			return;
		}
		for (const result of this.results) {
			const source = `npm:${result.name}`;
			const installed = this.packages.some(p => p.source === source || p.source.startsWith(`${source}@`));
			const row = append(this.resultsEl, $('.hps-row'));
			const main = append(row, $('.hps-main'));
			const title = append(main, $('.hps-name'));
			const name = append(title, $<HTMLAnchorElement>('a.hps-pkg.hps-mono', { href: '#' }, result.name));
			if (result.url) {
				this.resultsStore.add(addDisposableListener(name, EventType.CLICK, e => {
					e.preventDefault();
					void this.opener.open(URI.parse(result.url!), { openExternal: true });
				}));
			}
			append(title, $('span.hps-id.hps-mono', undefined, result.version));
			if (result.description) {
				append(main, $('.hps-sub.hps-desc', undefined, result.description));
			}
			const actions = append(row, $('.hps-actions'));
			if (installed) {
				append(actions, $('span.hps-tag', undefined, localize('hydra.ps.isInstalled', "Installed")));
			} else {
				this.button(actions, localize('hydra.ps.install', "Install"), 'secondary', this.resultsStore, () => this.install(source, this.scope())).classList.add('hps-requires-idle');
			}
		}
		this.setBusy(this.busy);
	}

	private showProgress(text: string, isError = false): void {
		this.progressEl.textContent = text;
		this.progressEl.classList.toggle('hps-error', isError);
	}

	private setBusy(busy: boolean): void {
		this.busy = busy;
		this.root.classList.toggle('hps-busy', busy);
		for (const el of this.root.querySelectorAll<HTMLButtonElement>('.hps-requires-idle')) {
			el.disabled = busy;
		}
	}

	// --- helpers --------------------------------------------------------------------------------

	private section(parent: HTMLElement, title: string, description: string): HTMLElement {
		const section = append(parent, $('section.hps-section'));
		append(section, $('h2.hps-h2', undefined, title));
		append(section, $('p.hps-desc', undefined, description));
		return section;
	}

	private button(parent: HTMLElement, label: string, kind: ButtonKind, store: DisposableStore, run: () => unknown): HTMLButtonElement {
		const button = append(parent, $<HTMLButtonElement>(`button.hps-btn.hps-${kind}`, { type: 'button' }, label));
		store.add(addDisposableListener(button, EventType.CLICK, () => void run()));
		return button;
	}
}
