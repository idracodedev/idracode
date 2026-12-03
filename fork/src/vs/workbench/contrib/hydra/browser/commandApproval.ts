/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * What "Always allow" adds to the allowed commands. An entry such as
 * `npm test` covers that command with any arguments (`npm test -- foo`), but
 * only a plain command: anything that chains, pipes, redirects or substitutes
 * (`npm test && rm -rf x`) always asks. For a tool a pi package added, it
 * adds `tool:<name>`, which covers every call of that tool. The host checks
 * the list (see permissions.ts in hydra-pi-host); this has to agree with it.
 */

/** Tools whose second word says what they do (`git status` vs `git push`). */
const TWO_WORD = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'git', 'cargo', 'go', 'make', 'docker', 'kubectl', 'python', 'python3', 'uv', 'pip', 'deno', 'dotnet', 'gradle', 'mvn']);

/** Shell syntax that runs more than the first command, or writes files. */
const COMPOUND = /[;&|`<>\n]|\$\(/;

/** Whether `command` is one plain command (no chaining, pipes, redirects or substitution). */
export function isPlainCommand(command: string): boolean {
	return !COMPOUND.test(command);
}

/** What "Always allow" would add for `command`; undefined when it is not a plain command. */
export function commandPrefix(command: string): string | undefined {
	const words = command.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0 || !isPlainCommand(command)) {
		return undefined;
	}
	const [first, second] = words;
	return TWO_WORD.has(first) && second && !second.startsWith('-') ? `${first} ${second}` : first;
}

/** Tools whose input is a shell command; any other tool that asks is a pi package's. */
export function isShellTool(toolName: string): boolean {
	return toolName === 'bash' || toolName === 'powershell';
}

/** Allow-list entries that name a package's tool (`tool:web_search`) rather than a command. */
export const TOOL_ENTRY = 'tool:';
