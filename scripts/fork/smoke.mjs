// Smoke test: launch the dev build under Playwright, open the agent panel, send a message, screenshot.
//   node scripts/fork/smoke.mjs [vscodeDir] [outDir] [theme]
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const vscode = resolve(process.argv[2] ?? "vscode");
const out = resolve(process.argv[3] ?? ".smoke");
mkdirSync(out, { recursive: true });
const theme = process.argv[4] ?? 'Idra Light';
const slug = theme.toLowerCase().replace(/\W+/g, '-');
const require = createRequire(join(vscode, 'package.json'));
const { _electron } = require('playwright-core');

const userData = mkdtempSync(join(tmpdir(), 'hydra-ud-'));
mkdirSync(join(userData, 'User'), { recursive: true });
const { writeFileSync, existsSync, readdirSync } = await import('node:fs');
// A scratch workspace, so the agent's edits and shell commands never touch the repo.
const workspace = join(userData, 'workspace');
mkdirSync(workspace, { recursive: true });
writeFileSync(join(workspace, 'package.json'), readFileSync(join(vscode, '..', 'packages', 'hydra-pi-host', 'package.json')));
const baseSettings = {
	'workbench.colorTheme': theme,
	'workbench.startupEditor': 'none',
	'window.titleBarStyle': 'custom',
	'window.dialogStyle': 'custom',
	'idra.inlineEdit.model': 'hydra-faux/faux-1',
	'idra.autocomplete.model': 'hydra-faux/faux-1',
	'idra.autocomplete.debounceMs': 100,
};
const writeUserSettings = (extra = {}) => writeFileSync(join(userData, 'User', 'settings.json'), JSON.stringify({ ...baseSettings, ...extra }));
writeUserSettings();

// Keep pi away from the real ~/.pi/agent and any provider keys in the shell,
// so the smoke test never spends anyone's credits. HYDRA_PI_FAUX gives the host
// a fake provider that thinks, reads a file and answers, so a real turn runs.
const agentDir = join(userData, 'pi-agent');
mkdirSync(agentDir, { recursive: true });
// Keep almost nothing verbatim on compaction, so the short smoke chat has something to summarize.
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
// Agents' git worktrees go here, not to ~/.hydra/worktrees. The workspace is
// a git repository, so a new agent can get one.
const worktreeRoot = join(userData, 'worktrees');
const { execFileSync } = await import('node:child_process');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'smoke', GIT_AUTHOR_EMAIL: 'smoke@localhost', GIT_COMMITTER_NAME: 'smoke', GIT_COMMITTER_EMAIL: 'smoke@localhost' } }).trim();
git(workspace, 'init', '-q', '-b', 'main');
git(workspace, 'add', '-A');
git(workspace, 'commit', '-q', '-m', 'start');
// A fake Cursor for the first-run import, so the real one in ~ is never read.
const importHome = join(userData, 'import-home');
const cursorUser = join(importHome, 'Library', 'Application Support', 'Cursor', 'User');
mkdirSync(join(cursorUser, 'snippets'), { recursive: true });
mkdirSync(join(importHome, '.cursor', 'extensions'), { recursive: true });
writeFileSync(join(cursorUser, 'settings.json'), `{
	// comments and trailing commas, as people write them
	"files.trimTrailingWhitespace": true,
	"cursor.cpp.enablePartialAccepts": true,
	"workbench.startupEditor": "welcomePage",
	"workbench.colorTheme": "Monokai",
}`);
writeFileSync(join(cursorUser, 'keybindings.json'), JSON.stringify([
	{ key: 'ctrl+alt+j', command: 'workbench.action.toggleSidebarVisibility' },
	{ key: 'cmd+k', command: 'aipopup.action.modal.generate' },
]));
writeFileSync(join(cursorUser, 'snippets', 'smoke.code-snippets'), JSON.stringify({ hello: { prefix: 'hello', body: 'hello' } }));
writeFileSync(join(importHome, '.cursor', 'extensions', 'extensions.json'), '[]');
// Its Open Recent list: a project that still exists, a workspace file, the
// smoke workspace itself (Idra has it already), one that's gone and a remote.
const oldProject = join(importHome, 'projects', 'old-project');
mkdirSync(oldProject, { recursive: true });
const teamWorkspace = join(importHome, 'projects', 'team.code-workspace');
writeFileSync(teamWorkspace, JSON.stringify({ folders: [{ path: 'old-project' }] }));
const { pathToFileURL } = await import('node:url');
const fileUri = path => pathToFileURL(path).href;
const cursorRecents = { entries: [
	{ folderUri: fileUri(oldProject) },
	{ folderUri: fileUri(workspace) },
	{ folderUri: fileUri(join(importHome, 'projects', 'deleted')) },
	{ folderUri: 'vscode-remote://ssh-remote%2Bbox/home/me/app', remoteAuthority: 'ssh-remote+box' },
	{ workspace: { id: 'team', configPath: fileUri(teamWorkspace) } },
] };
mkdirSync(join(cursorUser, 'globalStorage'), { recursive: true });
await new Promise((done, fail) => {
	const sqlite3 = require('@vscode/sqlite3');
	const db = new sqlite3.Database(join(cursorUser, 'globalStorage', 'state.vscdb'), error => {
		if (error) { return fail(error); }
		db.serialize(() => {
			db.run('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
			db.run('INSERT INTO ItemTable VALUES (?, ?)', ['history.recentlyOpenedPathsList', JSON.stringify(cursorRecents)]);
			db.close(error => error ? fail(error) : done());
		});
	});
});
const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(_API_KEY|_TOKEN|_SECRET)$/i.test(k)));

const app = await _electron.launch({
	executablePath: join(vscode, '.build/electron/Idra Code.app/Contents/MacOS/Idra'),
	args: [vscode, `--user-data-dir=${userData}`, `--extensions-dir=${join(userData, 'ext')}`, `--shared-data-dir=${join(userData, 'shared')}`, '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', workspace],
	env: { ...isolatedEnv, PI_CODING_AGENT_DIR: agentDir, HYDRA_WORKTREE_ROOT: worktreeRoot, HYDRA_PI_FAUX: '1', IDRA_IMPORT_HOME: importHome, NODE_ENV: 'development', VSCODE_DEV: '1', VSCODE_CLI: '1' },
	cwd: vscode,
	timeout: 90_000,
});
const logs = [];
app.process().stdout?.on('data', d => logs.push(String(d)));
app.process().stderr?.on('data', d => logs.push(String(d)));

const consoleErrors = [];
try {
	const page = await app.firstWindow({ timeout: 90_000 });
	page.on('console', m => {
		if (/hydra/i.test(m.text())) { logs.push('[console] ' + m.text()); }
		if (/RangeError|LEAKED/i.test(m.text()) || (m.type() === 'error' && /contrib\/hydra\/|inlineEdit|zoneWidget/i.test(m.text()))) { consoleErrors.push(m.text().slice(0, 2000)); }
	});
	page.on('pageerror', e => consoleErrors.push('pageerror: ' + (e.stack ?? e.message)));
	await page.setViewportSize?.({ width: 1400, height: 860 }).catch(() => { });
	await page.waitForSelector('.monaco-workbench', { timeout: 90_000 });
	await page.waitForTimeout(2500);

	const runCommand = async (label) => {
		await page.keyboard.press('Meta+Shift+P');
		await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
		await page.keyboard.type(label);
		await page.waitForTimeout(600);
		await page.keyboard.press('Enter');
		await page.waitForTimeout(800);
	};

	// First run offers to bring the fake Cursor's setup over; importing keeps what Idra has set.
	const offer = page.locator('.notification-toast', { hasText: 'Bring your setup over from Cursor' });
	await offer.waitFor({ timeout: 30_000 }).catch(() => { throw new Error('No first-run import offer'); });
	await offer.locator('.monaco-button', { hasText: 'Import from Cursor' }).click();
	const imported = page.locator('.notification-toast', { hasText: 'Imported from Cursor' });
	await imported.waitFor({ timeout: 30_000 }).catch(async () => { throw new Error('Import did not finish: ' + await page.locator('.notification-toast').allInnerTexts()); });
	const importedText = (await imported.innerText()).replace(/\s+/g, ' ');
	const settingsNow = JSON.parse(readFileSync(join(userData, 'User', 'settings.json'), 'utf8'));
	const keybindingsNow = JSON.parse(readFileSync(join(userData, 'User', 'keybindings.json'), 'utf8'));
	if (settingsNow['files.trimTrailingWhitespace'] !== true || 'cursor.cpp.enablePartialAccepts' in settingsNow || settingsNow['workbench.startupEditor'] !== 'none' || settingsNow['workbench.colorTheme'] !== theme) {
		throw new Error('Imported settings wrong: ' + JSON.stringify(settingsNow));
	}
	if (keybindingsNow.length !== 1 || keybindingsNow[0].key !== 'ctrl+alt+j') { throw new Error('Imported keybindings wrong: ' + JSON.stringify(keybindingsNow)); }
	if (!existsSync(join(userData, 'User', 'snippets', 'smoke.code-snippets'))) { throw new Error('Snippet not imported'); }
	if (!/1 setting, 1 keybinding, 1 snippet file, 2 recent projects\./.test(importedText) || !/Kept 2 settings/.test(importedText)) { throw new Error('Import summary: ' + importedText); }
	await runCommand('Notifications: Clear All Notifications');
	// Open Recent: Idra's own project first, then Cursor's in Cursor's order.
	await runCommand('File: Open Recent...');
	const recentLabels = (await page.locator('.quick-input-list .monaco-list-row .label-name').allInnerTexts()).map(t => t.trim());
	await page.keyboard.press('Escape');
	const order = ['old-project', 'team (Workspace)'].map(name => recentLabels.findIndex(l => l.startsWith(name.split(' ')[0])));
	if (order.includes(-1) || !(order[0] < order[1]) || recentLabels.some(l => /deleted|app$/.test(l))) { throw new Error('Open Recent after import: ' + JSON.stringify(recentLabels)); }
	console.log('EDITOR IMPORT: offered on first run, settings, keybinding, snippet and recent projects imported, Idra settings kept OK');

	await runCommand('Idra: Focus Agent');
	await page.waitForSelector('.hydra-agent .hydra-input', { timeout: 15_000 });
	await page.screenshot({ path: join(out, 'agent-empty.png') });

	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('Read package.json and tell me what this package is.');
	await page.keyboard.press('Enter');
	// Mid-stream: the read step shows first, then the answer streams in.
	await page.waitForSelector('.hydra-agent .hydra-step, .hydra-agent .hydra-error', { timeout: 60_000 });
	await page.screenshot({ path: join(out, `agent-streaming-${slug}.png`) });
	await page.waitForFunction(() => /demo|hydra-pi-host|describes|couldn't read/i.test(document.querySelector('.hydra-agent .hydra-prose')?.textContent ?? '') || !!document.querySelector('.hydra-agent .hydra-error'), undefined, { timeout: 60_000 });
	await page.waitForTimeout(1500);
	await page.screenshot({ path: join(out, `agent-after-send-${slug}.png`) });
	// The bar above the chat shows the model, the mode, the cost and how full the context is.
	await page.waitForFunction(() => /^\$[\d.]+$/.test(document.querySelector('.hydra-agent .hydra-agent-bar .hydra-usage-cost')?.textContent ?? '') && /^[\d.]+[kM]? \/ [\d.]+[kM]?$/.test(document.querySelector('.hydra-agent .hydra-agent-bar .hydra-usage-label')?.textContent ?? ''), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Agent bar usage: ' + await page.$eval('.hydra-agent .hydra-agent-bar', e => e.textContent).catch(() => 'no bar')); });
	for (const control of ['.hydra-model', '.hydra-mode']) {
		if (!await page.$(`.hydra-agent .hydra-agent-bar ${control}`)) { throw new Error(control + ' is not in the bar above the chat'); }
	}
	console.log('AGENT BAR:', await page.$eval('.hydra-agent .hydra-agent-bar', e => e.innerText.replace(/\s+/g, ' ')));

	const transcript = await page.$eval('.hydra-agent .hydra-transcript', el => el.innerText);
	console.log('TRANSCRIPT:\n' + transcript);
	const turn = await page.$eval('.hydra-agent .hydra-transcript', el => ({
		error: el.querySelector('.hydra-error')?.textContent ?? null,
		steps: [...el.querySelectorAll('.hydra-step')].map(s => ({ text: s.textContent, error: s.classList.contains('error') })),
		prose: el.querySelector('.hydra-prose')?.textContent ?? '',
		markdown: {
			strong: el.querySelector('.hydra-prose strong')?.textContent ?? null,
			list: el.querySelectorAll('.hydra-prose li').length,
			code: !!el.querySelector('.hydra-prose div[data-code] .monaco-tokenized-source, .hydra-prose pre code'),
		},
	}));
	if (turn.error) { throw new Error('Agent turn failed: ' + turn.error); }
	if (!turn.steps.some(s => /^read/.test(s.text) && /package\.json/.test(s.text) && !s.error)) { throw new Error('Expected a successful read step for package.json, got ' + JSON.stringify(turn.steps)); }
	if (!/hydra-pi-host/.test(turn.prose)) { throw new Error('Expected the answer to name the package, got: ' + turn.prose); }
	if (turn.markdown.strong !== 'hydra-pi-host' || !turn.markdown.list || !turn.markdown.code || turn.prose.includes('**')) {
		throw new Error('Expected the answer rendered as markdown, got ' + JSON.stringify(turn.markdown));
	}
	console.log('AGENT TURN: read step + streamed markdown answer OK');

	// The context meter opens a menu: compact now (with what to keep), or turn auto-compaction off and on.
	const piSettings = () => { try { return JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')); } catch { return {}; } };
	const contextMenu = async (item) => {
		await page.click('.hydra-agent .hydra-agent-bar .hydra-usage-context');
		await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
		await page.keyboard.type(item);
		await page.waitForTimeout(300);
		await page.keyboard.press('Enter');
	};
	await contextMenu('Compact Now');
	await page.waitForFunction(() => /What should the summary keep/.test(document.querySelector('.quick-input-widget')?.textContent ?? ''), undefined, { timeout: 5_000 });
	await page.keyboard.type('keep the file names');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-transcript .hydra-compaction', { timeout: 20_000 })
		.catch(async () => { throw new Error('No compaction marker: ' + await page.$eval('.hydra-agent .hydra-transcript', e => e.innerText.slice(-400))); });
	console.log('COMPACTION:', await page.$eval('.hydra-agent .hydra-transcript .hydra-compaction', e => e.textContent));
	await page.screenshot({ path: join(out, `agent-compacted-${slug}.png`) });
	await contextMenu('Auto-Compaction');
	for (let i = 0; i < 20 && piSettings().compaction?.enabled !== false; i++) { await page.waitForTimeout(200); }
	if (piSettings().compaction?.enabled !== false) { throw new Error('Auto-compaction was not turned off: ' + JSON.stringify(piSettings())); }
	await page.waitForFunction(() => /Auto-compaction is off/.test(document.querySelector('.hydra-agent .hydra-usage-context')?.title ?? ''), undefined, { timeout: 5_000 });
	await contextMenu('Turn On Auto-Compaction');
	for (let i = 0; i < 20 && piSettings().compaction?.enabled !== true; i++) { await page.waitForTimeout(200); }
	if (piSettings().compaction?.enabled !== true) { throw new Error('Auto-compaction was not turned back on'); }
	console.log('AUTO-COMPACTION: off and on again OK');

	// Spending limits: faux replies are free, so today's spend comes from a session saved
	// earlier. Over the daily limit, a message is refused, goes back to the composer and
	// the transcript says why; the bar shows it in red.
	const spentDir = join(agentDir, 'sessions', '--elsewhere--');
	mkdirSync(spentDir, { recursive: true });
	writeFileSync(join(spentDir, 'spent.jsonl'), JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'anthropic', timestamp: Date.now(), usage: { cost: { total: 2 } } } }) + '\n');
	writeUserSettings({ 'idra.agent.spendLimitPerDay': 1, 'idra.agent.spendLimitPerAgent': 5 });
	await page.waitForFunction(() => /^\$[\d.]+ \/ \$1 today$/.test(document.querySelector('.hydra-agent .hydra-usage-cost')?.textContent ?? '') && document.querySelector('.hydra-agent .hydra-usage-cost')?.classList.contains('over-limit'), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Bar does not show the limit: ' + await page.$eval('.hydra-agent .hydra-usage-cost', e => e.textContent + ' ' + e.className)); });
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('One more question');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-transcript .hydra-spend-limit', { timeout: 10_000 });
	const refused = await page.$eval('.hydra-agent .hydra-transcript .hydra-spend-limit', e => e.innerText.replace(/\s+/g, ' '));
	if (!/Not sent: agents have spent \$2\.00 today/.test(refused) || !/Change Limits/.test(refused)) { throw new Error('Spend limit notice: ' + refused); }
	if (await page.$('.hydra-agent .hydra-user[data-turn] .hydra-user-text >> text=One more question')) { throw new Error('The refused message stayed in the transcript'); }
	if (!/One more question/.test(await page.$eval('.hydra-agent .hydra-input', e => e.textContent ?? ''))) { throw new Error('The refused message did not go back to the composer'); }
	console.log('SPEND LIMIT:', refused);
	await page.screenshot({ path: join(out, `agent-spend-limit-${slug}.png`) });
	writeUserSettings();
	await page.waitForFunction(() => !/\//.test(document.querySelector('.hydra-agent .hydra-usage-cost')?.textContent ?? '/'), undefined, { timeout: 10_000 });
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
	await page.keyboard.press('Backspace');

	// Paths in the transcript are links: inline code in the answer, the read step's file and a
	// markdown link. Cmd+E makes the agent fill the window; a file link brings the editor in beside it.
	await page.waitForSelector('.hydra-agent .hydra-prose code.hydra-file-link', { timeout: 10_000 });
	await page.waitForSelector('.hydra-agent .hydra-step-target.hydra-file-link', { timeout: 10_000 });
	const layout = () => page.evaluate(() => {
		const width = sel => document.querySelector(sel)?.getBoundingClientRect().width ?? 0;
		const tab = document.querySelector('.part.editor .tab.active')?.textContent ?? '';
		return { editor: Math.round(width('.part.editor')), agent: Math.round(width('.part.auxiliarybar')), window: innerWidth, tab };
	});
	const waitLayout = async (test, what) => {
		for (let i = 0; i < 40; i++) {
			const l = await layout();
			if (test(l)) { return l; }
			await page.waitForTimeout(150);
		}
		throw new Error(what + ': ' + JSON.stringify(await layout()));
	};
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.press('Meta+E');
	const agentOnly = await waitLayout(l => l.editor === 0 && l.agent > l.window * 0.7, 'Cmd+E did not make the agent fill the window');
	await page.screenshot({ path: join(out, `agent-only-${slug}.png`) });
	await page.click('.hydra-agent .hydra-prose code.hydra-file-link');
	const beside = await waitLayout(l => l.editor > 200 && l.agent > 200 && /package\.json/.test(l.tab), 'A file link did not open the editor beside the agent');
	await page.screenshot({ path: join(out, `agent-beside-${slug}.png`) });
	await page.keyboard.press('Meta+E');
	await waitLayout(l => l.editor === 0, 'Cmd+E did not go back to the agent');
	await page.click('.hydra-agent .hydra-prose a');
	await waitLayout(l => l.editor > 200 && l.agent > 200, 'A markdown file link did not open the editor');
	// Its target is a range (package.json:2–4): the lines are selected.
	await page.waitForFunction(() => /Ln 4,.*selected/.test(document.querySelector('#status\\.editor\\.selection')?.textContent ?? ''), undefined, { timeout: 5_000 })
		.catch(async () => { throw new Error('Range link did not select lines 2–4: ' + await page.$eval('#status\\.editor\\.selection', el => el.textContent).catch(() => 'no status')); });
	await page.keyboard.press('Meta+E');
	await waitLayout(l => l.editor === 0, 'Cmd+E did not go back to the agent (2)');
	await page.keyboard.press('Meta+E');
	await waitLayout(l => l.editor > 200 && l.agent > 200, 'Cmd+E did not go back to the code');
	await page.click('.hydra-agent .hydra-step-target.hydra-file-link', { modifiers: ['Meta'] });
	await waitLayout(l => l.agent === 0 && l.editor > l.window * 0.5, 'Cmd+click did not open a full editor');
	await runCommand('Idra: Focus Agent');
	await waitLayout(l => l.agent > 200 && l.editor > 200, 'The agent did not come back');
	console.log('AGENT VIEW: file links, Cmd+E agent-only and back, link opens beside, Cmd+click full OK', JSON.stringify({ agentOnly, beside }));

	// Switch the open agent's model from the label in the composer.
	await page.click('.hydra-agent .hydra-model');
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	await page.keyboard.type('Faux 2');
	await page.waitForTimeout(500);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => /Switched to faux-2/.test(document.querySelector('.hydra-agent .hydra-transcript')?.textContent ?? ''), undefined, { timeout: 10_000 });
	const label = await page.$eval('.hydra-agent .hydra-model', el => el.textContent);
	if (!/faux-2|Faux 2/i.test(label ?? '')) { throw new Error('Model label did not follow the switch: ' + label); }
	console.log('MODEL SWITCH: open agent now on', label);

	// New agent, then reopen the first one from the recent list.
	await runCommand('Idra: New Agent');
	await page.waitForSelector('.hydra-agent .hydra-recent-item', { timeout: 15_000 });
	await page.screenshot({ path: join(out, `agent-recent-${slug}.png`) });
	await page.click('.hydra-agent .hydra-recent-item');
	await page.waitForSelector('.hydra-agent .hydra-user', { timeout: 15_000 });
	const reopened = await page.$eval('.hydra-agent .hydra-transcript', el => ({
		user: el.querySelector('.hydra-user')?.textContent ?? '',
		steps: el.querySelectorAll('.hydra-step').length,
		prose: el.querySelector('.hydra-prose')?.textContent ?? '',
	}));
	if (!/package\.json/.test(reopened.user) || !reopened.steps || !/hydra-pi-host/.test(reopened.prose)) {
		throw new Error('Reopened agent lost its transcript: ' + JSON.stringify(reopened));
	}
	await page.screenshot({ path: join(out, `agent-reopened-${slug}.png`) });
	console.log('REOPEN: transcript restored,', await page.$eval('.hydra-agent .hydra-model', el => el.textContent));

	// Editor features, on a scratch copy of a source file (Cmd+K and friends must not touch the repo).
	const fixture = join(workspace, 'fixture.ts');
	writeFileSync(fixture, readFileSync(join(vscode, '..', 'packages', 'hydra-pi-host', 'src', 'context.ts')));
	const editorText = () => page.$eval('.editor-instance .view-lines', el => el.innerText.replace(/\u00a0/g, ' '));
	const goToLine = async (n) => {
		await page.keyboard.press('Control+G');
		await page.keyboard.type(String(n));
		await page.keyboard.press('Enter');
		await page.waitForTimeout(300);
	};
	await page.keyboard.press('Meta+P');
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	await page.keyboard.type(fixture);
	await page.waitForTimeout(800);
	await page.keyboard.press('Enter');
	await page.waitForSelector('.editor-instance .view-lines', { timeout: 10_000 });
	await page.waitForTimeout(800);

	// Copy lines 8-9 from the editor, paste into the agent: a reference, not the code.
	await goToLine(8);
	await page.keyboard.press('Meta+ArrowLeft');
	await page.keyboard.press('Shift+ArrowDown');
	await page.keyboard.press('Shift+ArrowDown');
	await page.keyboard.press('Meta+C');
	await runCommand('Idra: Focus Agent');
	await page.keyboard.press('Meta+V');
	await page.waitForTimeout(300);
	const pasted = await page.$eval('.hydra-agent .hydra-input', el => ({ label: el.querySelector('.hydra-pill')?.getAttribute('data-label') ?? '', shown: el.querySelector('.hydra-pill')?.textContent ?? '', text: el.textContent }));
	if (!/^@\S*fixture\.ts:8-9$/.test(pasted.label) || pasted.shown !== 'fixture.ts:8-9') { throw new Error('Pasted code did not become a pill: ' + JSON.stringify(pasted)); }
	const chip = await page.$eval('.hydra-agent .hydra-context-chip', el => el.hidden ? '(hidden)' : el.textContent);
	if (chip !== 'fixture.ts') { throw new Error('Editor context chip shows ' + chip); }
	await page.screenshot({ path: join(out, `agent-paste-${slug}.png`) });
	// One backspace eats the space after the pill, the next the whole pill.
	await page.keyboard.press('Backspace');
	await page.keyboard.press('Backspace');
	if (await page.$('.hydra-agent .hydra-input .hydra-pill')) { throw new Error('Backspace did not remove the pill'); }
	if (!await page.evaluate(() => document.activeElement?.classList.contains('hydra-input') && document.activeElement.contains(getSelection()?.anchorNode ?? null))) { throw new Error('Caret left the agent input after removing the pill'); }
	await page.keyboard.press('Meta+A');
	await page.keyboard.press('Backspace');
	if (!/const OPEN/.test(await editorText())) { throw new Error('Select All + Backspace in the agent input changed the file'); }
	console.log('PASTE: became pill', pasted.shown, '(' + pasted.label + '), backspace removes it | context chip:', chip);

	// Cmd+K: edit, reject, edit again, accept, undo.
	await page.click('.editor-instance .view-lines');
	await goToLine(8);
	const before = await editorText();
	await page.keyboard.press('Meta+K');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'visible', timeout: 5_000 });
	await page.keyboard.type('add a comment');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-inline-edit-added', { timeout: 10_000 });
	if (!/faux edit: add a comment/.test(await editorText())) { throw new Error('Inline edit did not land'); }
	await page.screenshot({ path: join(out, `inline-edit-review-${slug}.png`) });
	await page.keyboard.press('Escape');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'detached', timeout: 5_000 });
	if (/faux edit/.test(await editorText())) { throw new Error('Reject left the edit in'); }
	await page.keyboard.press('Meta+K');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'visible', timeout: 5_000 });
	await page.keyboard.type('second try');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-inline-edit-added', { timeout: 10_000 });
	await page.keyboard.press('Meta+Enter');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'detached', timeout: 5_000 });
	// The editor redraws the accepted text and drops the highlight a frame later.
	let accepted = false;
	for (let i = 0; i < 20 && !accepted; i++) {
		accepted = /faux edit: second try/.test(await editorText()) && !await page.$('.hydra-inline-edit-added');
		if (!accepted) { await page.waitForTimeout(100); }
	}
	if (!accepted) { throw new Error('Accept did not keep the edit cleanly'); }
	await page.keyboard.press('Meta+Z');
	await page.waitForTimeout(300);
	if (/faux edit/.test(await editorText())) { throw new Error('Undo did not remove the accepted edit'); }
	console.log('CMD+K: edit, reject, accept and undo OK');

	// Cmd+K then Cmd+C still comments the line (the chord goes through the prompt).
	await goToLine(8);
	await page.keyboard.press('Meta+K');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'visible', timeout: 5_000 });
	await page.keyboard.press('Meta+C');
	await page.waitForSelector('.hydra-inline-edit-input', { state: 'detached', timeout: 5_000 });
	await page.waitForTimeout(300);
	if (!/\/\/ const OPEN/.test(await editorText())) { throw new Error('Cmd+K Cmd+C did not comment the line'); }
	await page.keyboard.press('Meta+Z');
	console.log('CMD+K CHORD: Cmd+K Cmd+C still comments');

	// Autocomplete: ghost text after a pause, Tab accepts.
	await goToLine(9);
	await page.keyboard.press('End');
	await page.keyboard.press('Enter');
	await page.keyboard.type('const extra = ', { delay: 30 });
	await page.waitForSelector('.ghost-text-decoration, .ghost-text', { timeout: 10_000 });
	await page.screenshot({ path: join(out, `autocomplete-${slug}.png`) });
	await page.keyboard.press('Tab');
	await page.waitForTimeout(300);
	if (!/const extra = \/\* faux completion \*\//.test(await editorText())) { throw new Error('Tab did not accept the completion'); }
	console.log('AUTOCOMPLETE: ghost text shown and accepted');
	await page.keyboard.press('Meta+Z');
	await page.keyboard.press('Meta+Z');

	// Next edit: the faux model renames FAUX_NEXT_EDIT, a change that isn't an
	// insert at the cursor, so it comes as an inline edit. Tab jumps to it, Tab accepts.
	await goToLine(9);
	await page.keyboard.press('End');
	await page.keyboard.press('Enter');
	await page.keyboard.type('const FAUX_NEXT_EDIT = 1;', { delay: 30 });
	let renamed = false;
	for (let i = 0; i < 20 && !renamed; i++) {
		await page.waitForTimeout(500);
		if (i >= 4) { await page.keyboard.press('Tab'); }
		renamed = /const fauxNextEdit = 1;/.test(await editorText());
		if (i === 3) { await page.screenshot({ path: join(out, `next-edit-${slug}.png`) }); }
	}
	if (!renamed) { throw new Error('Next-edit suggestion was not offered or not accepted'); }
	console.log('NEXT EDIT: inline edit offered and accepted');
	await page.keyboard.press('Meta+Z');

	// Agent change review: the faux model's `faux-edit` reads the fixture and edits two lines.
	// Drop what the editor tests left unsaved first, so the editor shows the file on disk.
	await page.keyboard.press('Escape');
	await runCommand('File: Revert File');
	const original = readFileSync(fixture, 'utf8');
	const disk = () => readFileSync(fixture, 'utf8');
	const waitDisk = async (test, what) => {
		for (let i = 0; i < 50; i++) {
			if (test(disk())) { return; }
			await page.waitForTimeout(200);
		}
		throw new Error(what + '; file now starts:\n' + disk().slice(0, 600));
	};
	const agentEdit = async () => {
		const done = await page.$$eval('.hydra-agent .hydra-prose', els => els.filter(e => /ready for review/.test(e.textContent ?? '')).length);
		await runCommand('Idra: Focus Agent');
		await page.keyboard.type(`faux-edit ${fixture}`);
		await page.keyboard.press('Enter');
		await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /ready for review/.test(e.textContent ?? '')).length > n, done, { timeout: 30_000 });
	};
	await agentEdit();
	await waitDisk(t => t.includes(' // faux edit') && t.includes('// added by faux'), 'Agent edit did not reach the file');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	const panel = await page.$eval('.hydra-agent .hydra-changes', el => el.innerText.replace(/\s+/g, ' '));
	if (!/1 file changed/.test(panel) || !/fixture\.ts/.test(panel)) { throw new Error('Changes panel shows: ' + panel); }
	await page.screenshot({ path: join(out, `agent-changes-panel-${slug}.png`) });
	await page.click('.hydra-agent .hydra-change');
	await page.waitForSelector('.editor-instance .hydra-agent-change-added', { timeout: 10_000 });
	await goToLine(1);
	await page.waitForTimeout(400);
	const review = await page.evaluate(() => ({
		toolbars: document.querySelectorAll('.editor-instance .hydra-agent-hunk-toolbar').length,
		removed: document.querySelectorAll('.editor-instance .hydra-agent-change-removed').length,
		fileBar: document.querySelector('.editor-instance .hydra-agent-file-bar')?.textContent ?? '',
	}));
	if (review.toolbars !== 2 || review.removed !== 1 || !/2 agent changes/.test(review.fileBar)) { throw new Error('Editor review shows ' + JSON.stringify(review)); }
	await page.screenshot({ path: join(out, `agent-changes-editor-${slug}.png`) });
	// Undo the first hunk (the changed line), keep the rest of the file.
	await page.click('.editor-instance .hydra-agent-hunk-toolbar:not([hidden]) .hydra-agent-hunk-undo');
	await waitDisk(t => !t.includes(' // faux edit') && t.includes('// added by faux'), 'Hunk undo did not put the line back');
	await page.waitForFunction(() => document.querySelectorAll('.editor-instance .hydra-agent-hunk-toolbar').length === 1, undefined, { timeout: 5_000 });
	await page.click('.editor-instance .hydra-agent-file-bar button.primary');
	await page.waitForSelector('.editor-instance .hydra-agent-change-added', { state: 'detached', timeout: 5_000 });
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { state: 'detached', timeout: 5_000 });
	const kept = disk();
	if (!kept.includes('// added by faux')) { throw new Error('Keep file lost the kept change'); }
	console.log('CHANGE REVIEW: panel, inline diff, hunk undo and keep file OK');

	// A second edit, then Undo all from the panel: back to what was kept.
	await agentEdit();
	await waitDisk(t => t.includes(' // faux edit'), 'Second agent edit did not reach the file');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	await page.getByRole('button', { name: 'Undo all' }).click();
	await waitDisk(t => t === kept, 'Undo all did not restore the kept file');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { state: 'detached', timeout: 5_000 });
	// Restore to before the first faux-edit message: the file as it was before any agent edit.
	const firstEdit = page.locator('.hydra-agent .hydra-user').filter({ hasText: 'faux-edit' }).first();
	await firstEdit.hover();
	await firstEdit.locator('.hydra-restore').click();
	await page.waitForSelector('.monaco-dialog-box', { timeout: 5_000 });
	await page.screenshot({ path: join(out, `agent-restore-dialog-${slug}.png`) });
	await page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: 'Restore' }).click();
	await waitDisk(t => t === original, 'Restore did not put the file back as before the message');
	console.log('CHECKPOINT: undo all and restore to before a message OK');

	// Shell commands: the faux model's `faux-shell` appends a line with printf. It waits for Run or Skip.
	const proseCount = (re) => page.$$eval('.hydra-agent .hydra-prose', (els, src) => els.filter(e => new RegExp(src).test(e.textContent ?? '')).length, re);
	const agentShell = async () => {
		await runCommand('Idra: Focus Agent');
		await page.keyboard.type(`faux-shell ${fixture}`);
		await page.keyboard.press('Enter');
		await page.waitForSelector('.hydra-agent .hydra-approval:not(.settled)', { timeout: 30_000 });
	};
	const skippedBefore = await proseCount('did not run');
	await agentShell();
	const card = await page.$eval('.hydra-agent .hydra-approval:not(.settled)', el => ({ text: el.innerText, always: !!el.querySelector('.hydra-approval-always') }));
	if (!/printf/.test(card.text) || card.always) { throw new Error('Approval card shows ' + JSON.stringify(card)); }
	await page.screenshot({ path: join(out, `agent-approval-${slug}.png`) });
	await page.click('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-skip');
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /did not run/.test(e.textContent ?? '')).length > n, skippedBefore, { timeout: 30_000 });
	if (disk() !== original) { throw new Error('A skipped command changed the file'); }
	const ranBefore = await proseCount('Ran the command');
	await agentShell();
	await page.click('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-run');
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /Ran the command/.test(e.textContent ?? '')).length > n, ranBefore, { timeout: 30_000 });
	await waitDisk(t => t === original + '// shell edit\n', 'The shell command did not append its line');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	const shellPanel = await page.$eval('.hydra-agent .hydra-changes', el => el.innerText.replace(/\s+/g, ' '));
	if (!/fixture\.ts/.test(shellPanel)) { throw new Error('Shell change not under review: ' + shellPanel); }
	await page.screenshot({ path: join(out, `agent-shell-change-${slug}.png`) });
	await page.getByRole('button', { name: 'Undo all' }).click();
	await waitDisk(t => t === original, 'Undo all did not take back the shell edit');
	console.log('SHELL: approval skip and run, shell edit reviewed and undone OK');

	// Permission modes, switched with Shift+Tab in the message box. The faux
	// reviewer allows every command but rm.
	const modeLabel = () => page.$eval('.hydra-agent .hydra-mode', el => el.textContent?.trim());
	const nextMode = async (expected) => {
		await page.click('.hydra-agent .hydra-input');
		await page.keyboard.press('Shift+Tab');
		await page.waitForFunction(want => document.querySelector('.hydra-agent .hydra-mode')?.textContent?.trim() === want, expected, { timeout: 5_000 })
			.catch(async () => { throw new Error(`Mode is ${await modeLabel()}, expected ${expected}`); });
	};
	if (await modeLabel() !== 'Ask') { throw new Error('Default mode is ' + await modeLabel()); }
	await nextMode('Auto');
	const autoRan = await proseCount('Ran the command');
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type(`faux-shell ${fixture}`);
	await page.keyboard.press('Enter');
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /Ran the command/.test(e.textContent ?? '')).length > n, autoRan, { timeout: 30_000 });
	if (await page.$('.hydra-agent .hydra-approval:not(.settled)')) { throw new Error('Auto mode asked about a safe command'); }
	const autoRow = await page.$$eval('.hydra-agent .hydra-step.auto-allowed', els => els.map(e => e.textContent));
	if (autoRow.length !== 1) { throw new Error('No auto-allowed step: ' + JSON.stringify(autoRow)); }
	await waitDisk(t => t === original + '// shell edit\n', 'The auto-allowed command did not run');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	await page.screenshot({ path: join(out, `agent-auto-${slug}.png`) });
	await page.getByRole('button', { name: 'Undo all' }).click();
	await waitDisk(t => t === original, 'Undo all did not take back the auto-allowed edit');
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type(`faux-rm ${fixture}`);
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-reason', { timeout: 30_000 });
	const reason = await page.$eval('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-reason', el => el.textContent);
	if (!/deletes files/.test(reason ?? '')) { throw new Error('Reviewer reason: ' + reason); }
	await page.screenshot({ path: join(out, `agent-auto-ask-${slug}.png`) });
	await page.click('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-skip');
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	if (disk() !== original) { throw new Error('A skipped rm changed the file'); }
	console.log('AUTO MODE: safe command auto-allowed, risky one asked with the reason OK');

	await nextMode('Full access');
	await nextMode('Read only');
	const failedBefore = await proseCount('edit failed');
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type(`faux-edit ${fixture}`);
	await page.keyboard.press('Enter');
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /edit failed: Read-only mode/.test(e.textContent ?? '')).length > n, failedBefore, { timeout: 30_000 });
	if (disk() !== original) { throw new Error('Read-only mode let an edit through'); }
	await page.screenshot({ path: join(out, `agent-read-only-${slug}.png`) });
	await nextMode('Ask');
	console.log('READ ONLY: edit blocked OK; modes cycle back to Ask');

	// A tool the way a pi package adds one (the faux provider's faux_note)
	// asks like a command; "Always allow" adds tool:faux_note.
	const notedBefore = await proseCount('Added the note');
	const askNote = async () => {
		await page.click('.hydra-agent .hydra-input');
		await page.keyboard.type(`faux-note ${fixture}`);
		await page.keyboard.press('Enter');
	};
	await askNote();
	await page.waitForSelector('.hydra-agent .hydra-approval:not(.settled)', { timeout: 30_000 });
	const toolCard = await page.$eval('.hydra-agent .hydra-approval:not(.settled)', el => el.innerText);
	if (!/Use faux_note\?/.test(toolCard) || !/"path"/.test(toolCard) || !/Always allow faux_note/.test(toolCard)) { throw new Error('Package tool card: ' + toolCard); }
	await page.screenshot({ path: join(out, `agent-package-tool-${slug}.png`) });
	await page.click('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-always');
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /Added the note/.test(e.textContent ?? '')).length > n, notedBefore, { timeout: 30_000 });
	await waitDisk(t => t === original + '// faux note\n', 'The package tool did not add its note');
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	await askNote();
	await page.waitForFunction(n => [...document.querySelectorAll('.hydra-agent .hydra-prose')].filter(e => /Added the note/.test(e.textContent ?? '')).length > n + 1, notedBefore, { timeout: 30_000 });
	if (await page.$('.hydra-agent .hydra-approval:not(.settled)')) { throw new Error('An allowed package tool asked again'); }
	await page.getByRole('button', { name: 'Undo all' }).click();
	await waitDisk(t => t === original, 'Undo all did not take back the package tool\'s notes');
	console.log('PACKAGE TOOL: asked, always allowed, change reviewed and undone OK');

	// A package that asks through ctx.ui (the faux provider's faux_ask): its
	// questions are cards in the transcript, its status shows above the input.
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('faux-ask');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-question[data-kind="select"]:not(.settled)', { timeout: 30_000 });
	const selectCard = await page.$eval('.hydra-agent .hydra-question:not(.settled)', el => el.innerText);
	if (!/Pick a color/.test(selectCard) || !/Green/.test(selectCard)) { throw new Error('Package select card: ' + selectCard); }
	await page.screenshot({ path: join(out, `agent-package-question-${slug}.png`) });
	// While a question waits, the working line says so, with the time.
	const working = await page.$eval('.hydra-agent .hydra-working', el => ({ hidden: el.hidden, waiting: el.classList.contains('waiting'), text: el.innerText }));
	if (working.hidden || !working.waiting || !/Waiting for you/.test(working.text) || !/\d+s/.test(working.text)) { throw new Error('Working line while a question waits: ' + JSON.stringify(working)); }
	await page.locator('.hydra-agent .hydra-question:not(.settled) .hydra-question-option', { hasText: 'Green' }).click();
	await page.waitForSelector('.hydra-agent .hydra-question[data-kind="confirm"]:not(.settled)', { timeout: 10_000 });
	const confirmCard = await page.$eval('.hydra-agent .hydra-question:not(.settled)', el => el.innerText);
	if (!/Use Green\?/.test(confirmCard) || !/remember it/.test(confirmCard)) { throw new Error('Package confirm card: ' + confirmCard); }
	await page.locator('.hydra-agent .hydra-question:not(.settled) button.primary').click();
	await page.waitForFunction(() => [...document.querySelectorAll('.hydra-agent .hydra-prose')].some(e => /The user picked Green\./.test(e.textContent ?? '')), undefined, { timeout: 30_000 });
	await page.waitForFunction(() => document.querySelector('.hydra-agent .hydra-package-strip:not([hidden])')?.textContent?.includes('Color: Green'), undefined, { timeout: 5_000 });
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	if (!await page.$eval('.hydra-agent .hydra-working', el => el.hidden)) { throw new Error('Working line still shown after the turn'); }
	await page.screenshot({ path: join(out, `agent-package-answered-${slug}.png`) });
	console.log('PACKAGE QUESTIONS: select and confirm answered, status shown, working line waited OK');

	// ask_user: the model asks; "Something else…" turns the choice into a typed answer.
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('faux-ask-user');
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-question[data-kind="select"]:not(.settled)', { timeout: 30_000 });
	const askCard = await page.$eval('.hydra-agent .hydra-question:not(.settled)', el => el.innerText);
	if (!/Which test runner\?/.test(askCard) || !/Vitest/.test(askCard) || !/Something else/.test(askCard)) { throw new Error('ask_user card: ' + askCard); }
	await page.screenshot({ path: join(out, `agent-ask-user-${slug}.png`) });
	await page.locator('.hydra-agent .hydra-question:not(.settled) .hydra-question-option', { hasText: 'Something else' }).click();
	await page.waitForSelector('.hydra-agent .hydra-question[data-kind="input"]:not(.settled) input', { timeout: 10_000 });
	await page.keyboard.type('Bun test');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => [...document.querySelectorAll('.hydra-agent .hydra-prose')].some(e => /The user answered: Bun test/.test(e.textContent ?? '')), undefined, { timeout: 30_000 });
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	await page.screenshot({ path: join(out, `agent-ask-user-answered-${slug}.png`) });
	console.log('ASK USER: choice, then own answer, reached the model OK');

	// Several agents: a second one asks while the user looks at the first; its
	// question waits (tab status, badge) and is answered after switching back.
	const tabs = () => page.$$eval('.hydra-agent .hydra-agent-tabs:not([hidden]) .hydra-agent-tab', els => els.map(e => ({ title: e.querySelector('.hydra-agent-title')?.textContent ?? '', status: e.dataset.status ?? '', current: e.classList.contains('current'), draft: e.classList.contains('draft') })));
	await runCommand('Idra: New Agent');
	const draftTabs = await tabs();
	if (draftTabs.length !== 2 || !draftTabs[1].draft || !draftTabs[1].current) { throw new Error('New agent tabs: ' + JSON.stringify(draftTabs)); }
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type(`faux-shell ${fixture}`);
	await page.keyboard.press('Enter');
	await page.waitForSelector('.hydra-agent .hydra-approval:not(.settled)', { timeout: 30_000 });
	await page.locator('.hydra-agent .hydra-agent-tab').first().click();
	await page.waitForFunction(() => /Bun test/.test(document.querySelector('.hydra-agent .hydra-transcript')?.textContent ?? ''), undefined, { timeout: 10_000 })
		.catch(() => { throw new Error('Switching back did not show the first agent\'s transcript'); });
	if (await page.$('.hydra-agent .hydra-approval:not(.settled)')) { throw new Error('The second agent\'s question showed in the first agent'); }
	const bothTabs = await tabs();
	if (bothTabs.length !== 2 || !bothTabs[0].current || bothTabs[1].status !== 'waiting') { throw new Error('Tabs while the second agent waits: ' + JSON.stringify(bothTabs)); }
	const badge = await page.$$eval('.badge-content', els => els.map(e => e.textContent));
	await page.screenshot({ path: join(out, `agent-tabs-waiting-${slug}.png`) });
	await page.keyboard.press('Meta+Shift+BracketRight');
	await page.waitForTimeout(300);
	if (!(await tabs())[1].current) {
		await page.locator('.hydra-agent .hydra-agent-tab').nth(1).click();
	}
	await page.waitForSelector('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-run', { timeout: 10_000 });
	await page.click('.hydra-agent .hydra-approval:not(.settled) .hydra-approval-run');
	await waitDisk(t => t === original + '// shell edit\n', 'The waiting agent\'s command did not run after answering');
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	await page.waitForSelector('.hydra-agent .hydra-changes .hydra-change', { timeout: 10_000 });
	await page.getByRole('button', { name: 'Undo all' }).click();
	await waitDisk(t => t === original, 'Undo all did not take back the second agent\'s edit');
	if ((await tabs())[1].status !== 'idle') { throw new Error('Answered agent still shows ' + JSON.stringify(await tabs())); }
	await page.locator('.hydra-agent .hydra-agent-tab.current .hydra-agent-close').click();
	await page.waitForFunction(() => !!document.querySelector('.hydra-agent .hydra-agent-tabs')?.hidden, undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Closing the second agent left tabs: ' + JSON.stringify(await tabs())); });
	if (!/Bun test/.test(await page.$eval('.hydra-agent .hydra-transcript', el => el.textContent ?? ''))) { throw new Error('Closing the second agent did not go back to the first'); }
	console.log('AGENT TABS: background question waited, answered after switching, tab closed OK | badges:', JSON.stringify(badge));

	// Projects pane: projects from any folder, each with its agents. A folder
	// with a saved pi session shows up under Add Project; a new agent started
	// from its row runs there, and clicking an agent opens its chat.
	const other = join(userData, 'other-project');
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, 'README.md'), '# other project\n');
	const otherSessions = join(agentDir, 'sessions', `--${other.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
	mkdirSync(otherSessions, { recursive: true });
	writeFileSync(join(otherSessions, '2026-01-01T00-00-00-000Z_smoke.jsonl'),
		JSON.stringify({ type: 'session', version: 3, id: 'smoke-other', timestamp: '2026-01-01T00:00:00.000Z', cwd: other }) + '\n' +
		JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Earlier work in the other project' }], timestamp: 1767225601000 } }) + '\n' +
		JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', provider: 'anthropic', content: [{ type: 'text', text: 'Done.' }], usage: { cost: { total: 0.5 } }, timestamp: 1767225602000 } }) + '\n');
	await runCommand('Show Projects');
	await page.waitForSelector('.hydra-projects .hydra-project', { timeout: 15_000 });
	const projectRows = () => page.$$eval('.hydra-projects .hydra-project', els => els.map(e => ({
		path: e.dataset.path ?? '', open: e.classList.contains('open'),
		agents: [...e.querySelectorAll('.hydra-project-agent:not(.saved)')].map(a => ({ title: a.querySelector('.hydra-project-agent-title')?.textContent ?? '', status: a.dataset.status ?? '' })),
		saved: [...e.querySelectorAll('.hydra-project-agent.saved .hydra-project-agent-title')].map(a => a.textContent ?? ''),
	})));
	const firstRows = await projectRows();
	if (firstRows.length !== 1 || firstRows[0].path !== workspace || !firstRows[0].open || firstRows[0].agents.length !== 1) { throw new Error('Projects before adding: ' + JSON.stringify(firstRows)); }
	await page.click('.pane-header .codicon-new-folder, .title-actions .codicon-new-folder').catch(() => runCommand('Idra: Add Project'));
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	await page.keyboard.type('other-project');
	await page.waitForTimeout(500);
	await page.keyboard.press('Enter');
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project')].some(e => e.dataset.path === p), other, { timeout: 10_000 });
	await page.waitForFunction(() => [...document.querySelectorAll('.hydra-projects .hydra-project-agent.saved')].some(e => /Earlier work/.test(e.textContent ?? '')), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Saved session missing under the other project: ' + JSON.stringify(await projectRows())); });
	// What its agents spent, from the saved session.
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project')].find(e => e.dataset.path === p)?.querySelector('.hydra-project-cost:not([hidden])')?.textContent === '$0.50', other, { timeout: 15_000 })
		.catch(async () => { throw new Error('Project cost: ' + await page.$$eval('.hydra-project-cost', els => els.map(e => e.outerHTML).join(' '))); });
	console.log('PROJECT COST OK');
	// New agent in the other project, from its row.
	const otherRow = page.locator(`.hydra-projects .hydra-project[data-path="${other}"] .hydra-project-row`);
	await otherRow.hover();
	await otherRow.locator('.hydra-project-action.codicon-add').click();
	await page.waitForFunction(() => document.querySelector('.hydra-agent .hydra-project-chip:not([hidden])')?.textContent === 'other-project', undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Project chip after New Agent here: ' + await page.$eval('.hydra-agent .hydra-project-chip', e => e.hidden + ' ' + e.textContent)); });
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('say ok');
	await page.keyboard.press('Enter');
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project')].find(e => e.dataset.path === p)?.querySelector('.hydra-project-agent:not(.saved)'), other, { timeout: 15_000 })
		.catch(async () => { throw new Error('The new agent did not show under its project: ' + JSON.stringify(await projectRows())); });
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	await page.waitForTimeout(500);
	await page.screenshot({ path: join(out, `projects-${slug}.png`) });
	const bothRows = await projectRows();
	console.log('PROJECTS:', JSON.stringify(bothRows));
	// Click the first project's agent: its chat opens.
	await page.locator(`.hydra-projects .hydra-project[data-path="${workspace}"] .hydra-project-agent:not(.saved)`).first().click();
	await page.waitForFunction(() => /Bun test/.test(document.querySelector('.hydra-agent .hydra-transcript')?.textContent ?? ''), undefined, { timeout: 10_000 })
		.catch(() => { throw new Error('Clicking an agent in Projects did not open its chat'); });
	const projectTabs = await tabs();
	if (projectTabs.length !== 2 || !projectTabs[0].current) { throw new Error('Tabs after clicking an agent in Projects: ' + JSON.stringify(projectTabs)); }
	console.log('PROJECTS: added from pi sessions, new agent in another folder, agent opened from the pane OK');

	// Agents run in the app, not the window: a reload keeps them and shows the same one.
	await runCommand('Developer: Reload Window');
	await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
	await page.waitForFunction(() => document.querySelectorAll('.hydra-agent .hydra-agent-tabs:not([hidden]) .hydra-agent-tab').length === 2, undefined, { timeout: 30_000 })
		.catch(async () => { throw new Error('Agents after reload: ' + JSON.stringify(await tabs().catch(() => []))); });
	await page.waitForFunction(() => /Bun test/.test(document.querySelector('.hydra-agent .hydra-transcript')?.textContent ?? ''), undefined, { timeout: 15_000 })
		.catch(() => { throw new Error('After reload the window did not show its agent again'); });
	await page.waitForTimeout(800);
	await page.screenshot({ path: join(out, `projects-after-reload-${slug}.png`) });
	// Switching projects swaps the window's folder in place: no reload, agents untouched.
	await page.evaluate(() => { window.__hydraNoReload = true; });
	await runCommand('Limit Agent Tabs to Open Projects');
	await page.waitForFunction(() => /\+1 elsewhere/.test(document.querySelector('.hydra-agent .hydra-agent-more')?.textContent ?? ''), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Filtered tabs: ' + JSON.stringify(await tabs())); });
	if ((await tabs()).length !== 1) { throw new Error('Filtered tabs: ' + JSON.stringify(await tabs())); }
	// The first switch restarts the extension host; the palette may miss a beat meanwhile.
	const showProjects = async () => {
		for (let i = 0; i < 4; i++) {
			await runCommand('Show Projects');
			if (await page.waitForSelector('.hydra-projects .hydra-project', { state: 'visible', timeout: 5_000 }).then(() => true, () => false)) { return; }
			await page.keyboard.press('Escape');
		}
		throw new Error('Show Projects did not open the pane');
	};
	const projectOpen = p => page.evaluate(p => [...document.querySelectorAll('.hydra-projects .hydra-project')].find(e => e.dataset.path === p)?.classList.contains('open') ?? false, p);
	await showProjects();
	await page.locator(`.hydra-projects .hydra-project[data-path="${other}"] .hydra-project-name`).click();
	await page.waitForFunction(p => !!document.querySelector('.explorer-folders-view') && document.title.includes(p.split('/').pop()), other, { timeout: 30_000 })
		.catch(async () => { throw new Error('Window title after switching: ' + await page.title()); });
	await showProjects();
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project.open')].map(e => e.dataset.path).join() === p, other, { timeout: 15_000 })
		.catch(async () => { throw new Error('Open projects after switching: ' + JSON.stringify(await projectRows())); });
	if (!await page.evaluate(() => window.__hydraNoReload)) { throw new Error('Switching projects reloaded the window'); }
	await page.waitForFunction(() => document.querySelectorAll('.hydra-agent .hydra-agent-tab').length === 2 && !document.querySelector('.hydra-agent .hydra-agent-more'), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('Tabs after switching: ' + JSON.stringify(await tabs())); });
	await page.waitForTimeout(800);
	await page.screenshot({ path: join(out, `switch-${slug}.png`) });
	await page.locator(`.hydra-projects .hydra-project[data-path="${workspace}"] .hydra-project-name`).click();
	await showProjects();
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project.open')].map(e => e.dataset.path).join() === p, workspace, { timeout: 30_000 })
		.catch(async () => { throw new Error('Open projects after switching back: ' + JSON.stringify(await projectRows())); });
	if (!await page.evaluate(() => window.__hydraNoReload) || await projectOpen(other)) { throw new Error('Switching back reloaded the window or kept the other folder'); }
	await runCommand('Limit Agent Tabs to Open Projects');
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-agent-more') && document.querySelectorAll('.hydra-agent .hydra-agent-tab').length === 2, undefined, { timeout: 10_000 });
	console.log('SWITCH: project swapped in place without a reload, agent filter on and off OK');
	// Close the other project's agent, so later steps see one agent as before.
	const otherTab = page.locator('.hydra-agent .hydra-agent-tab').nth(1);
	await otherTab.hover();
	await otherTab.locator('.hydra-agent-close').click();
	await page.waitForFunction(() => !!document.querySelector('.hydra-agent .hydra-agent-tabs')?.hidden, undefined, { timeout: 10_000 });
	console.log('RELOAD: both agents kept, the shown one restored OK');

	// Own worktree: off by default, turned on in the composer for one agent;
	// the agent runs on branch hydra/<words>, listed under its project, and
	// is merged back from its branch chip.
	await runCommand('Idra: New Agent');
	const worktreeChip = '.hydra-agent .hydra-worktree-chip';
	await page.waitForFunction(s => { const c = document.querySelector(s); return c && !c.hidden && c.getAttribute('aria-pressed') === 'false'; }, worktreeChip, { timeout: 10_000 })
		.catch(async () => { throw new Error('No "Own worktree" toggle for a new agent in a git repository: ' + await page.$eval(worktreeChip, e => e.hidden + ' ' + e.outerHTML)); });
	if (await page.$eval(worktreeChip, e => e.textContent) !== 'Checkout') { throw new Error('Worktree chip should say Checkout: ' + await page.$eval(worktreeChip, e => e.textContent)); }
	// The chip opens a picker: this agent's choice, and the default.
	await page.click(worktreeChip);
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	await page.keyboard.type('Own Worktree');
	await page.waitForTimeout(300);
	await page.keyboard.press('Enter');
	await page.waitForFunction(s => document.querySelector(s)?.getAttribute('aria-pressed') === 'true' && document.querySelector(s)?.textContent === 'Own worktree', worktreeChip, { timeout: 5_000 })
		.catch(async () => { throw new Error('Picking Own Worktree did not switch the chip: ' + await page.$eval(worktreeChip, e => e.outerHTML)); });
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('say ok in a worktree');
	await page.keyboard.press('Enter');
	await page.waitForFunction(s => document.querySelector(s)?.classList.contains('branch') && document.querySelector(s)?.textContent === 'say-ok-in-a', worktreeChip, { timeout: 15_000 })
		.catch(async () => { throw new Error('Branch chip after starting in a worktree: ' + await page.$eval(worktreeChip, e => e.outerHTML)); });
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	if (!git(workspace, 'branch', '--list', 'hydra/say-ok-in-a')) { throw new Error('No branch hydra/say-ok-in-a: ' + git(workspace, 'branch')); }
	const worktreeList = git(workspace, 'worktree', 'list');
	if (!worktreeList.includes('say-ok-in-a')) { throw new Error('No worktree: ' + worktreeList); }
	await showProjects();
	await page.waitForFunction(p => [...document.querySelectorAll('.hydra-projects .hydra-project')].find(e => e.dataset.path === p)?.querySelector('.hydra-project-agent-branch')?.textContent === 'say-ok-in-a', workspace, { timeout: 10_000 })
		.catch(async () => { throw new Error('The worktree agent is not under its project with its branch: ' + JSON.stringify(await projectRows())); });
	await page.screenshot({ path: join(out, `worktree-${slug}.png`) });
	// Merge it back: the agent there is closed first, after asking.
	await page.click(worktreeChip);
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	await page.keyboard.type('Merge into');
	await page.waitForTimeout(300);
	await page.keyboard.press('Enter');
	await page.waitForSelector('.monaco-dialog-box', { timeout: 10_000 });
	await page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: 'Continue' }).click();
	for (let i = 0; i < 50 && git(workspace, 'branch', '--list', 'hydra/say-ok-in-a'); i++) { await page.waitForTimeout(200); }
	if (git(workspace, 'branch', '--list', 'hydra/say-ok-in-a') || git(workspace, 'worktree', 'list').includes('say-ok-in-a')) { throw new Error('Merging left the branch or worktree: ' + git(workspace, 'worktree', 'list')); }
	await page.waitForFunction(() => !document.querySelector('.hydra-projects .hydra-project-agent-branch'), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('The merged worktree agent is still listed: ' + JSON.stringify(await projectRows())); });
	console.log('WORKTREE: own worktree on, agent on its branch, listed under its project, merged back OK');

	// Harness view: the focused agent's tools (switchable), files and settings,
	// a reload that keeps the chat, and the exact request it last sent.
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('say harness start');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	await runCommand('Show Harness');
	await page.waitForSelector('.hydra-harness .hydra-harness-row.tool', { timeout: 15_000 })
		.catch(async () => { throw new Error('Harness view shows no tools: ' + await page.$eval('.hydra-harness', e => e.textContent).catch(() => 'no view')); });
	const harnessTools = () => page.$$eval('.hydra-harness .hydra-harness-row.tool', rows => rows.map(r => ({ name: r.querySelector('.hydra-harness-name')?.textContent ?? '', on: r.querySelector('input')?.checked ?? false, source: r.querySelector('.hydra-harness-source')?.textContent ?? '' })));
	const toolsBefore = await harnessTools();
	if (!toolsBefore.some(t => t.name === 'bash' && t.on && t.source === 'builtin') || !toolsBefore.some(t => t.name === 'read' && t.on)) { throw new Error('Harness tools: ' + JSON.stringify(toolsBefore)); }
	const sections = await page.$$eval('.hydra-harness .hydra-harness-section', els => els.map(e => e.dataset.section));
	for (const s of ['system', 'context', 'tools', 'extensions', 'skills', 'prompts', 'settings']) {
		if (!sections.includes(s)) { throw new Error('Harness view misses section ' + s + ': ' + JSON.stringify(sections)); }
	}
	// Token estimates: the header total, the tools subtotal and one per tool.
	const totalText = await page.$eval('.hydra-harness .hydra-harness-total', e => e.textContent ?? '');
	if (!/^~[\d.]+k? tokens each request/.test(totalText)) { throw new Error('Harness total: ' + totalText); }
	const toolTokens = await page.$$eval('.hydra-harness .hydra-harness-row.tool .hydra-harness-tokens', els => els.map(e => e.textContent));
	if (toolTokens.length !== toolsBefore.length || !toolTokens.every(t => /^~[\d.]+k?$/.test(t ?? ''))) { throw new Error('Harness tool tokens: ' + JSON.stringify(toolTokens)); }
	const toolsSubtotal = () => page.$eval('.hydra-harness [data-section="tools"] .hydra-harness-section-head .hydra-harness-tokens', e => e.textContent ?? '');
	const subtotalBefore = await toolsSubtotal();
	const bashRow = page.locator('.hydra-harness .hydra-harness-row.tool').filter({ has: page.locator('.hydra-harness-name', { hasText: /^bash$/ }) });
	await bashRow.locator('input').click();
	await page.waitForFunction(() => [...document.querySelectorAll('.hydra-harness .hydra-harness-row.tool')].some(r => r.querySelector('.hydra-harness-name')?.textContent === 'bash' && r.classList.contains('inactive')), undefined, { timeout: 5_000 })
		.catch(async () => { throw new Error('Switching bash off: ' + JSON.stringify(await harnessTools())); });
	const subtotalAfter = await toolsSubtotal();
	if (subtotalAfter === subtotalBefore) { throw new Error('Tools subtotal did not drop without bash: ' + subtotalBefore); }
	await page.click('.hydra-agent .hydra-input');
	await page.keyboard.type('say harness ok');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.hydra-agent .hydra-stop:not([hidden])'), undefined, { timeout: 30_000 });
	await page.waitForTimeout(400);
	await runCommand('Idra: Inspect Last Model Request');
	await page.waitForFunction(() => /"messages"/.test(document.querySelector('.editor-group-container.active .monaco-editor .view-lines')?.textContent ?? ''), undefined, { timeout: 10_000 })
		.catch(async () => { throw new Error('The request inspector shows no request body: ' + await page.$eval('.editor-group-container.active', e => e.textContent?.slice(0, 400)).catch(() => 'no editor')); });
	// The prompt is far down the body; find it with the editor's Find widget.
	await page.click('.editor-group-container.active .monaco-editor .view-lines');
	await page.keyboard.press('Meta+F');
	await page.waitForSelector('.editor-group-container.active .find-widget.visible', { timeout: 5_000 });
	await page.keyboard.type('say harness ok');
	await page.waitForTimeout(500);
	const found = await page.$eval('.editor-group-container.active .find-widget .matchesCount', e => e.textContent ?? '');
	if (!/^1 of/.test(found)) { throw new Error('The inspected request lacks the last prompt: ' + found); }
	await page.keyboard.press('Escape');
	const requestTab = await page.$eval('.editor-group-container.active .tab.active', e => e.textContent ?? '');
	if (!requestTab.includes('last-request.json')) { throw new Error('Inspector tab: ' + requestTab); }
	await page.screenshot({ path: join(out, `harness-${slug}.png`) });
	// Reload keeps the chat and the switched-off tool.
	await runCommand('Idra: Reload Agent Harness');
	await page.waitForTimeout(1_000);
	const toolsAfter = await harnessTools();
	if (!toolsAfter.some(t => t.name === 'bash' && !t.on)) { throw new Error('Reload switched bash back on: ' + JSON.stringify(toolsAfter)); }
	if (!/say harness ok/.test(await page.$eval('.hydra-agent .hydra-transcript', el => el.textContent ?? ''))) { throw new Error('Reloading the harness lost the chat'); }
	// Save as Default writes the switches to the user's defaultTools (the smoke test's own agent dir).
	const userSettings = join(agentDir, 'settings.json');
	const defaultTools = () => { try { return JSON.parse(readFileSync(userSettings, 'utf8')).defaultTools; } catch { return undefined; } };
	const pickInQuickInput = async (text) => {
		await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
		await page.keyboard.type(text);
		await page.waitForTimeout(300);
		await page.keyboard.press('Enter');
	};
	const harnessRow = (name) => page.locator('.hydra-harness .hydra-harness-row').filter({ has: page.locator('.hydra-harness-name', { hasText: name }) });
	await harnessRow('Save as Default…').click();
	await pickInQuickInput('For Me');
	for (let i = 0; i < 25 && !defaultTools(); i++) { await page.waitForTimeout(200); }
	if (!defaultTools()?.includes('-bash')) { throw new Error('Save as Default wrote: ' + JSON.stringify(defaultTools())); }
	await page.waitForFunction(() => /defaults: user/.test(document.querySelector('.hydra-harness')?.textContent ?? ''), undefined, { timeout: 5_000 });
	await bashRow.locator('input').click();
	await page.waitForFunction(() => [...document.querySelectorAll('.hydra-harness .hydra-harness-row.tool')].some(r => r.querySelector('.hydra-harness-name')?.textContent === 'bash' && !r.classList.contains('inactive')), undefined, { timeout: 5_000 });
	// Saving pi's usual tools again removes the setting.
	await harnessRow('Save as Default…').click();
	await pickInQuickInput('For Me');
	for (let i = 0; i < 25 && defaultTools(); i++) { await page.waitForTimeout(200); }
	if (defaultTools()) { throw new Error('Saving the usual tools left defaultTools: ' + JSON.stringify(defaultTools())); }
	// Edit Default Instructions creates the user's AGENTS.md and opens it.
	const userAgentsMd = join(agentDir, 'AGENTS.md');
	await harnessRow('Edit Default Instructions…').click();
	await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
	const choices = await page.$$eval('.quick-input-widget .quick-input-list .monaco-list-row', rows => rows.map(r => r.textContent ?? ''));
	if (choices.length < 2 || !choices.some(c => c.includes('Not created yet'))) { throw new Error('Default instruction files: ' + JSON.stringify(choices)); }
	await page.keyboard.press('Enter');
	for (let i = 0; i < 25 && !existsSync(userAgentsMd); i++) { await page.waitForTimeout(200); }
	if (!existsSync(userAgentsMd)) { throw new Error('Edit Default Instructions created no ' + userAgentsMd); }
	await page.waitForFunction(() => document.querySelector('.editor-group-container.active .tab.active')?.textContent?.includes('AGENTS.md'), undefined, { timeout: 5_000 });
	await page.screenshot({ path: join(out, `harness-defaults-${slug}.png`) });
	rmSync(userAgentsMd);
	await runCommand('View: Close All Editors');
	console.log('HARNESS: tools listed with sources, bash switched off and kept over a reload, saved as and cleared from user defaults, tokens ' + totalText + ' (tools ' + subtotalBefore + ' → ' + subtotalAfter + '), user AGENTS.md created, last request inspected OK |', toolsBefore.map(t => `${t.name}:${t.source}`).join(' '));

	// Checkpoints are saved, so a reopened session can still restore.
	const checkpointDir = join(userData, 'User', 'globalStorage', 'hydra-checkpoints');
	let saved = [];
	for (let i = 0; i < 25 && saved.length === 0; i++) {
		saved = existsSync(checkpointDir) ? readdirSync(checkpointDir).filter(f => f.endsWith('.json')) : [];
		if (saved.length === 0) { await page.waitForTimeout(200); }
	}
	const savedText = saved.map(f => readFileSync(join(checkpointDir, f), 'utf8')).join('');
	if (!savedText.includes('fixture.ts') || !savedText.includes('"turn"')) { throw new Error('No saved checkpoints in ' + checkpointDir + ': ' + saved.join(', ')); }
	console.log('CHECKPOINT FILES:', saved.length, 'saved');

	// Pi Settings page: providers from the host, and npm search results.
	await runCommand('Idra: Open Settings');
	await page.waitForSelector('.hydra-pi-settings .hps-section', { timeout: 15_000 });
	await page.waitForFunction(() => !document.querySelector('.hydra-pi-settings')?.innerText.includes('Searching npm'), undefined, { timeout: 30_000 }).catch(() => { });
	await page.waitForTimeout(800);
	await page.screenshot({ path: join(out, `pi-settings-${slug}.png`) });
	await page.$eval('.hydra-pi-settings', el => { el.scrollTop = el.scrollHeight; });
	await page.waitForTimeout(400);
	await page.screenshot({ path: join(out, `pi-settings-packages-${slug}.png`) });
	const settingsText = await page.$eval('.hydra-pi-settings', el => el.innerText);
	console.log('PI SETTINGS:\n' + settingsText.slice(0, 1500));
	const modelRows = await page.$$eval('.hydra-pi-settings .hps-row[data-setting^="idra."]', els => els.map(e => e.dataset.setting));
	if (!modelRows.includes('idra.autocomplete.model') || !modelRows.includes('idra.inlineEdit.model')) { throw new Error('Idra settings rows missing: ' + modelRows.join(', ')); }
	for (const row of ['idra.agent.permissionMode', 'idra.agent.reviewModel', 'idra.agent.allowedCommands', 'idra.agent.worktree']) {
		if (!modelRows.includes(row)) { throw new Error(row + ' row missing: ' + modelRows.join(', ')); }
	}
	const modeRow = page.locator('.hydra-pi-settings .hps-row[data-setting="idra.agent.permissionMode"]');
	await modeRow.locator('select').selectOption('auto');
	await page.waitForFunction(() => document.querySelector('.hydra-agent .hydra-mode')?.textContent?.trim() === 'Auto', undefined, { timeout: 5_000 });
	await page.waitForFunction(() => /reviewer model is set under Models/.test(document.querySelector('.hydra-pi-settings .hps-row[data-setting="idra.agent.permissionMode"]')?.textContent ?? ''), undefined, { timeout: 5_000 });
	await modeRow.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(out, `pi-settings-mode-${slug}.png`) });
	await modeRow.locator('select').selectOption('ask');
	console.log('PERMISSION MODE: settings select drives the composer pill OK');
	const allowedRow = page.locator('.hydra-pi-settings .hps-row[data-setting="idra.agent.allowedCommands"]');
	// The page re-renders when the mode setting lands, which can wipe what was typed: try again.
	for (let attempt = 0; ; attempt++) {
		await allowedRow.locator('input').fill('npm test');
		await allowedRow.locator('input').press('Enter');
		const added = await page.waitForFunction(() => [...document.querySelectorAll('.hydra-pi-settings .hps-chip')].some(c => c.textContent?.includes('npm test')), undefined, { timeout: 5_000 }).then(() => true, () => false);
		if (added) { break; }
		if (attempt === 2) { throw new Error('Adding an allowed command did not make a chip'); }
	}
	await allowedRow.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(out, `pi-settings-commands-${slug}.png`) });
	if (!await page.$$eval('.hydra-pi-settings .hps-chip', els => els.some(c => c.textContent?.includes('tool:faux_note')))) { throw new Error('Always allow did not add tool:faux_note'); }
	while (await page.$('.hydra-pi-settings .hps-chip-remove')) {
		const chips = await page.$$eval('.hydra-pi-settings .hps-chip', els => els.length);
		await page.locator('.hydra-pi-settings .hps-chip-remove').first().click();
		await page.waitForFunction(n => document.querySelectorAll('.hydra-pi-settings .hps-chip').length < n, chips, { timeout: 5_000 });
	}
	console.log('ALLOWED COMMANDS: add and remove OK');

	// Subscription sign-in, without a real browser: record what would open instead.
	const stubbed = await app.evaluate(({ shell }) => {
		globalThis.__hydraOpened = [];
		const stub = async (url) => { globalThis.__hydraOpened.push(url); };
		Object.defineProperty(shell, 'openExternal', { value: stub, writable: true, configurable: true });
		return shell.openExternal === stub;
	});
	if (!stubbed) {
		throw new Error('Could not stub shell.openExternal; skipping sign-in so no real browser opens.');
	}
	await page.$eval('.hydra-pi-settings', el => { el.scrollTop = 0; });
	// The faux provider counts as configured, so the list starts collapsed to it.
	const showMore = page.getByRole('button', { name: /^Show \d+ more providers$/ });
	if (await showMore.count()) { await showMore.click(); }
	const providerRow = (id) => page.locator(`.hydra-pi-settings .hps-row[data-provider="${id}"]`);
	const anthropicRow = providerRow('anthropic');
	await anthropicRow.scrollIntoViewIfNeeded();
	await anthropicRow.getByRole('button', { name: 'Sign in' }).click();
	// pi asks for the login method first (browser or pasted code): take the default.
	const method = await page.waitForSelector('.quick-input-widget input', { state: 'visible', timeout: 10_000 }).catch(() => null);
	if (method) { await page.waitForTimeout(300); await page.keyboard.press('Enter'); }
	await page.waitForSelector('.hydra-pi-settings .hps-login .hps-login-links', { timeout: 15_000 });
	await page.waitForTimeout(400);
	await page.screenshot({ path: join(out, `pi-settings-login-${slug}.png`) });
	const opened = await app.evaluate(() => globalThis.__hydraOpened);
	console.log('LOGIN PANEL:\n' + await page.$eval('.hydra-pi-settings .hps-login', el => el.innerText));
	console.log('OPENED:', opened.map(u => u.split('?')[0]));
	await page.getByRole('button', { name: 'Cancel sign-in' }).click();
	await page.waitForSelector('.hydra-pi-settings .hps-login', { state: 'detached', timeout: 5_000 });
	console.log('LOGIN CANCELLED: panel closed');

	// Copilot is what Hydra replaces: no pi provider row, no chat view, no status items.
	if (await providerRow('github-copilot').count()) { throw new Error('GitHub Copilot should not be offered as a provider'); }
	const copilotUi = await page.evaluate(() => [...document.querySelectorAll('.statusbar-item, .part.auxiliarybar .action-label, .part.titlebar .action-label, .part.activitybar .action-label')]
		.map(e => (e.getAttribute('id') ?? '') + ' ' + (e.getAttribute('aria-label') ?? ''))
		.filter(t => /copilot|codex|toggle chat/i.test(t)));
	if (copilotUi.length) { throw new Error('Copilot UI still visible: ' + JSON.stringify(copilotUi)); }
	console.log('COPILOT: hidden');

	// Open the settings page twice (reuses the one input) and let it sit, to catch late errors.
	await runCommand('Idra: Open Settings');
	await page.waitForTimeout(9000);
	console.log('CONSOLE ERRORS:', consoleErrors.length ? '\n' + consoleErrors.join('\n---\n') : 'none');
} catch (err) {
	console.log('SMOKE FAILED:', err);
	console.log('CONSOLE ERRORS:', consoleErrors.join('\n---\n') || 'none');
	const [page] = app.windows();
	if (page) { await page.screenshot({ path: join(out, 'agent-failure.png') }).catch(() => { }); }
} finally {
	console.log('LOGS (hydra lines):\n' + logs.join('').split('\n').filter(l => /hydra|pi host|piHost|error/i.test(l)).slice(-40).join('\n'));
	await app.close().catch(() => { });
}
