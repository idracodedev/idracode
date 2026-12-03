/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { PermissionMode } from '../../../../platform/hydra/common/piHost.js';

export interface PermissionModeInfo {
	mode: PermissionMode;
	label: string;
	description: string;
	icon: ThemeIcon;
}

/** In the order Shift+Tab cycles through them, safest first. */
export const PERMISSION_MODES: readonly PermissionModeInfo[] = [
	{
		mode: 'readOnly',
		label: localize('hydra.mode.readOnly', "Read only"),
		description: localize('hydra.mode.readOnlyDesc', "No file edits. Shell commands and package tools ask first."),
		icon: Codicon.lock,
	},
	{
		mode: 'ask',
		label: localize('hydra.mode.ask', "Ask"),
		description: localize('hydra.mode.askDesc', "Edits apply for review. Shell commands and package tools ask first."),
		icon: Codicon.shield,
	},
	{
		mode: 'auto',
		label: localize('hydra.mode.auto', "Auto"),
		description: localize('hydra.mode.autoDesc', "A reviewer model runs the commands and package tool calls it judges safe, and asks about the rest."),
		icon: Codicon.sparkle,
	},
	{
		mode: 'full',
		label: localize('hydra.mode.full', "Full access"),
		description: localize('hydra.mode.fullDesc', "Everything runs without asking."),
		icon: Codicon.unlock,
	},
];

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'ask';

export function permissionModeInfo(mode: unknown): PermissionModeInfo {
	return PERMISSION_MODES.find(m => m.mode === mode) ?? PERMISSION_MODES.find(m => m.mode === DEFAULT_PERMISSION_MODE)!;
}
