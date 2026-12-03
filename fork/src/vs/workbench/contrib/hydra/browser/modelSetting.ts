/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { ModelRef } from '../../../../platform/hydra/common/piHost.js';

/** A `provider/model-id` setting as a model ref, or undefined when it is empty or malformed. */
export function parseModelSetting(value: string | undefined): ModelRef | undefined {
	const slash = value?.indexOf('/') ?? -1;
	if (!value || slash <= 0 || slash === value.length - 1) {
		return undefined;
	}
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}
