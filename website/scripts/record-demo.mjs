import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const vscode = join(root, 'vscode');
const output = join(root, 'website/public/editor');
const require = createRequire(join(vscode, 'package.json'));
const { _electron } = require('playwright-core');
const scratch = await mkdtemp(join(tmpdir(), 'idra-demo-'));
const workspace = join(scratch, 'parcel');
const profile = join(scratch, 'profile');
const agent = join(scratch, 'pi');
const frames = join(scratch, 'frames');
const fixture = join(workspace, 'shipping.ts');
const original = `export type Zone = 'local' | 'regional' | 'remote';

const rates: Record<Zone, number> = {
  local: 4.5,
  regional: 8,
  remote: 13,
};

const freeShippingThreshold = 75;

export function shippingCost(total: number, zone: Zone) {
  if (total >= freeShippingThreshold) {
    return 0;
  }

  return rates[zone];
}

export function remainingForFreeShipping(total: number) {
  return Math.max(0, freeShippingThreshold - total);
}
`;
const fps = 12;
const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });

let app;
try {
  await Promise.all([workspace, agent, frames, join(profile, 'User')].map(path => mkdir(path, { recursive: true })));
  await writeFile(fixture, original);
  await writeFile(join(profile, 'User/settings.json'), JSON.stringify({
    'workbench.colorTheme': 'Hydra Dark',
    'workbench.startupEditor': 'none',
    'window.titleBarStyle': 'custom',
    'window.dialogStyle': 'custom',
    'editor.minimap.enabled': false,
    'editor.fontSize': 18,
    'workbench.activityBar.location': 'hidden',
    'workbench.statusBar.visible': false,
  }));
  git('init', '-q', '-b', 'main');
  git('add', 'shipping.ts');
  git('-c', 'user.name=Idra Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Add shipping sample');

  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(name)));
  app = await _electron.launch({
    executablePath: join(vscode, '.build/electron/Idra Code.app/Contents/MacOS/Idra'),
    args: [
      vscode, `--user-data-dir=${profile}`, `--extensions-dir=${join(scratch, 'extensions')}`,
      '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', workspace, fixture,
    ],
    env: {
      ...env,
      PI_CODING_AGENT_DIR: agent,
      HYDRA_WORKTREE_ROOT: join(scratch, 'worktrees'),
      HYDRA_PI_FAUX: '1',
      NODE_ENV: 'development',
      VSCODE_DEV: '1',
      VSCODE_CLI: '1',
    },
    cwd: vscode,
    timeout: 90_000,
  });
  const page = await app.firstWindow({ timeout: 90_000 });
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.locator('.monaco-workbench').waitFor();
  await page.locator('.tabs-container .tab').filter({ hasText: 'shipping.ts' }).first().waitFor({ timeout: 20_000 });
  await page.keyboard.press('Meta+Shift+P');
  await page.locator('.quick-input-widget input').waitFor();
  await page.keyboard.type('Hydra: Focus Agent');
  const focusAgent = page.locator('.quick-input-widget .monaco-list-row')
    .filter({ hasText: 'Focus Agent' }).first();
  await focusAgent.click({ timeout: 10_000 });
  const composer = page.locator('.hydra-agent .hydra-input');
  await composer.waitFor();
  await page.keyboard.press('Meta+B');
  await page.locator('.part.sidebar').waitFor({ state: 'hidden', timeout: 5_000 });
  await composer.click();
  await delay(500);

  const poster = join(scratch, 'poster.png');
  let done = false;
  const start = performance.now();
  const recording = (async () => {
    let count = 0;
    while (!done) {
      const screenshot = await page.screenshot({ scale: 'css' });
      const until = Math.ceil((performance.now() - start) * fps / 1000);
      do {
        count += 1;
        await writeFile(join(frames, `${String(count).padStart(4, '0')}.png`), screenshot);
      } while (count < until);
      await delay(Math.max(0, start + count * 1000 / fps - performance.now()));
    }
  })();
  try {
    await delay(450);
    await page.keyboard.type('faux-edit shipping.ts', { delay: 62 });
    await page.keyboard.press('Enter');

    const changes = page.locator('.hydra-agent .hydra-changes .hydra-change');
    await changes.waitFor({ timeout: 30_000 });
    await delay(950);
    await changes.click();

    const added = page.locator('.editor-instance .hydra-agent-change-added');
    await added.first().waitFor({ timeout: 10_000 });
    const undo = page.locator('.editor-instance .hydra-agent-hunk-toolbar:not([hidden]) .hydra-agent-hunk-undo').first();
    await undo.hover();
    await delay(850);
    await page.screenshot({ path: poster, scale: 'css' });
    await delay(2050);
    await undo.click();
    await page.waitForFunction(() => document.querySelectorAll('.editor-instance .hydra-agent-hunk-toolbar').length === 1);
    const partial = await readFile(fixture, 'utf8');
    assert(partial.includes('// added by faux') && !partial.includes(' // faux edit'));

    const keep = page.locator('.editor-instance .hydra-agent-file-bar button.primary');
    await keep.hover();
    await delay(900);
    await keep.click();
    await changes.waitFor({ state: 'detached' });
    assert.equal(await readFile(fixture, 'utf8'), partial);
    await delay(1750);
  } finally {
    done = true;
    await recording;
  }

  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
  await mkdir(output, { recursive: true });
  ffmpeg('-framerate', String(fps), '-i', join(frames, '%04d.png'),
    '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '22', '-movflags', '+faststart', join(output, 'edit-review.mp4'));
  ffmpeg('-i', poster, '-c:v', 'libwebp', '-quality', '90', join(output, 'edit-review.webp'));
  console.log('Recorded Idra reviewing an edit, undoing one hunk, and keeping the other.');
} finally {
  try {
    await app?.close();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
