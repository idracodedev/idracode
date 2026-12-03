/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { EditorInputCapabilities, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';

const piSettingsIcon = registerIcon('hydra-pi-settings-icon', Codicon.settingsGear, localize('hydra.piSettingsIcon', "Icon of the Hydra Settings editor."));

/** The Hydra Settings page: models, behavior, and pi's providers, keys and packages. One per window. */
export class PiSettingsEditorInput extends EditorInput {

	static readonly ID = 'workbench.input.hydraPiSettings';

	readonly resource = undefined;

	override get capabilities(): EditorInputCapabilities {
		return super.capabilities | EditorInputCapabilities.Singleton;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof PiSettingsEditorInput;
	}

	override get typeId(): string {
		return PiSettingsEditorInput.ID;
	}

	override getName(): string {
		return localize('hydra.piSettings', "Hydra Settings");
	}

	override getIcon(): ThemeIcon {
		return piSettingsIcon;
	}

	override async resolve(): Promise<null> {
		return null;
	}
}
