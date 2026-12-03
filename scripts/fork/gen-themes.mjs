// Generates the Hydra Light / Hydra Dark color themes from the design tokens
// (docs/DESIGN.md, design canvas). They layer on top of VS Code's 2026 themes,
// so anything not listed here keeps the upstream value.
//
//   node scripts/fork/gen-themes.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(root, 'fork', 'extensions', 'theme-defaults', 'themes');

const tokens = {
	light: {
		bg: '#FFFFFF', side: '#F6F6F7', sunk: '#EFEFF1', line: '#E4E4E7', line2: '#D4D4D8',
		ink: '#18181B', ink2: '#3F3F46', mute: '#67676F', faint: '#8E8E96',
		acc: '#C2410C', accSoft: '#FCEEE7', sel: '#E4E7EE',
		delBg: '#FCEBEA', del: '#A1261D', addBg: '#E6F4EA', add: '#17703A',
		btn: '#18181B', btnInk: '#FFFFFF', btnHover: '#3F3F46',
	},
	dark: {
		bg: '#161618', side: '#1C1C1F', sunk: '#27272B', line: '#2D2D32', line2: '#3B3B42',
		ink: '#E7E7EA', ink2: '#C3C3C9', mute: '#96969F', faint: '#6C6C75',
		acc: '#EE9267', accSoft: '#33221B', sel: '#283041',
		delBg: '#3A1F1E', del: '#EFA9A2', addBg: '#192D21', add: '#93D1A6',
		btn: '#E7E7EA', btnInk: '#161618', btnHover: '#C3C3C9',
	},
};

function colors(t) {
	return {
		// Base
		'foreground': t.ink2,
		'descriptionForeground': t.mute,
		'disabledForeground': t.faint,
		'icon.foreground': t.mute,
		'focusBorder': t.line2,
		'widget.border': t.line,
		'sash.hoverBorder': t.line2,
		'textLink.foreground': t.ink,
		'textLink.activeForeground': t.acc,
		'textPreformat.background': t.sunk,
		'textPreformat.foreground': t.ink2,
		'textCodeBlock.background': t.sunk,
		'textBlockQuote.background': t.side,
		'textBlockQuote.border': t.line2,
		'selection.background': t.sel,

		// Chrome: one quiet sidebar tone, the editor stays the brightest/darkest surface.
		'titleBar.activeBackground': t.side,
		'titleBar.inactiveBackground': t.side,
		'titleBar.activeForeground': t.ink2,
		'titleBar.inactiveForeground': t.faint,
		'titleBar.border': t.line,
		'activityBar.background': t.side,
		'activityBar.foreground': t.ink,
		'activityBar.inactiveForeground': t.faint,
		'activityBar.border': t.line,
		'activityBar.activeBorder': t.ink,
		'activityBarBadge.background': t.acc,
		'activityBarBadge.foreground': t.bg,
		'sideBar.background': t.side,
		'sideBar.foreground': t.ink2,
		'sideBar.border': t.line,
		'sideBarTitle.foreground': t.ink,
		'sideBarSectionHeader.background': t.side,
		'sideBarSectionHeader.foreground': t.mute,
		'sideBarSectionHeader.border': t.line,
		'panel.background': t.side,
		'panel.border': t.line,
		'panelTitle.activeForeground': t.ink,
		'panelTitle.inactiveForeground': t.faint,
		'panelTitle.activeBorder': t.ink,
		'statusBar.background': t.side,
		'statusBar.foreground': t.mute,
		'statusBar.border': t.line,
		'statusBar.noFolderBackground': t.side,
		'statusBar.debuggingBackground': t.accSoft,
		'statusBar.debuggingForeground': t.acc,
		'statusBarItem.remoteBackground': t.side,
		'statusBarItem.remoteForeground': t.ink2,

		// Tabs
		'editorGroupHeader.tabsBackground': t.side,
		'editorGroupHeader.tabsBorder': t.line,
		'editorGroup.border': t.line,
		'tab.activeBackground': t.bg,
		'tab.activeForeground': t.ink,
		'tab.activeBorderTop': t.ink,
		'tab.inactiveBackground': t.side,
		'tab.inactiveForeground': t.mute,
		'tab.border': t.line,
		'tab.hoverBackground': t.bg,

		// Lists
		'list.activeSelectionBackground': t.sel,
		'list.activeSelectionForeground': t.ink,
		'list.inactiveSelectionBackground': t.sunk,
		'list.hoverBackground': t.sunk,
		'list.focusOutline': t.line2,
		'list.highlightForeground': t.acc,

		// Inputs and buttons: black (light) / near-white (dark) primary buttons.
		'input.background': t.bg,
		'input.border': t.line2,
		'input.foreground': t.ink,
		'input.placeholderForeground': t.faint,
		'dropdown.background': t.bg,
		'dropdown.border': t.line2,
		'button.background': t.btn,
		'button.foreground': t.btnInk,
		'button.hoverBackground': t.btnHover,
		'button.secondaryBackground': t.sunk,
		'button.secondaryForeground': t.ink,
		'button.secondaryHoverBackground': t.line,
		'badge.background': t.sunk,
		'badge.foreground': t.ink2,
		'progressBar.background': t.acc,
		'quickInput.background': t.bg,
		'quickInputList.focusBackground': t.sel,
		'quickInputList.focusForeground': t.ink,
		'menu.background': t.bg,
		'menu.border': t.line,
		'menu.selectionBackground': t.sel,
		'menu.selectionForeground': t.ink,
		'editorWidget.background': t.bg,
		'editorWidget.border': t.line,
		'editorHoverWidget.background': t.bg,
		'editorHoverWidget.border': t.line,
		'notifications.background': t.bg,
		'notifications.border': t.line,

		// Editor
		'editor.background': t.bg,
		'editor.foreground': t.ink,
		'editorLineNumber.foreground': t.faint,
		'editorLineNumber.activeForeground': t.ink2,
		'editorCursor.foreground': t.ink,
		'editor.selectionBackground': t.sel,
		'editor.inactiveSelectionBackground': t.sunk,
		'editor.lineHighlightBackground': t.side,
		'editor.lineHighlightBorder': '#00000000',
		'editorIndentGuide.background1': t.line,
		'editorIndentGuide.activeBackground1': t.line2,
		'editorWhitespace.foreground': t.line2,
		'editorGutter.addedBackground': t.add,
		'editorGutter.deletedBackground': t.del,
		'editorGutter.modifiedBackground': t.mute,
		'diffEditor.insertedLineBackground': t.addBg,
		'diffEditor.removedLineBackground': t.delBg,
		'diffEditor.insertedTextBackground': t.addBg,
		'diffEditor.removedTextBackground': t.delBg,
		'gitDecoration.addedResourceForeground': t.add,
		'gitDecoration.untrackedResourceForeground': t.add,
		'gitDecoration.deletedResourceForeground': t.del,
		'gitDecoration.modifiedResourceForeground': t.ink2,
		'scrollbarSlider.background': t.line + 'AA',
		'scrollbarSlider.hoverBackground': t.line2 + 'CC',
		'scrollbarSlider.activeBackground': t.line2,
		'terminal.background': t.side,
		'terminal.foreground': t.ink2,
	};
}

mkdirSync(outDir, { recursive: true });
for (const [mode, t] of Object.entries(tokens)) {
	const name = mode === 'light' ? 'Hydra Light' : 'Hydra Dark';
	const theme = {
		$schema: 'vscode://schemas/color-theme',
		name,
		include: `./2026-${mode}.json`,
		type: mode,
		colors: colors(t),
	};
	const file = join(outDir, `hydra-${mode}.json`);
	writeFileSync(file, JSON.stringify(theme, null, '\t') + '\n');
	console.log('wrote', file);
}
