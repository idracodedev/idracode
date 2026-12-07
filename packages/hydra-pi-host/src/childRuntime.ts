/**
 * Lets pi extensions start Node children from inside the editor.
 *
 * Inside Idra the host runs on Electron's helper binary, not on `node`, and an app
 * opened from the Dock has the bare system PATH. Extensions that spawn workers
 * (pi-subagents' background runs, for one) look for `node` on PATH and for the
 * installed pi package next to themselves, and find neither. This gives them both:
 * a `node` at the end of PATH that runs Electron as Node, and the pi package the host uses.
 */
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** pi-subagents reads the host's pi package from here when it cannot resolve one itself. */
export const PI_PACKAGE_ROOT_ENV = "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT";

export function isNodeBinary(execPath: string): boolean {
	return /^node(js)?(\.exe)?$/i.test(basename(execPath));
}

/** A `node` that runs this Electron binary as plain Node. */
export function nodeShim(execPath: string): string {
	const quoted = `'${execPath.replace(/'/g, `'\\''`)}'`;
	return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted} "$@"\n`;
}

/** The pi package this host runs: the nearest node_modules copy above this module, as Node would resolve it. */
export function piPackageRoot(from: string = dirname(fileURLToPath(import.meta.url))): string | undefined {
	for (let dir = from; ; dir = dirname(dir)) {
		const root = join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
		try {
			const real = realpathSync(root);
			const pkg = JSON.parse(readFileSync(join(real, "package.json"), "utf8")) as { name?: string };
			if (pkg.name === "@earendil-works/pi-coding-agent") return real;
		} catch {
			// Not at this level; keep walking up.
		}
		if (dir === dirname(dir)) return undefined;
	}
}

export interface ChildRuntimeOptions {
	/** Where the `node` shim goes. */
	binDir: string;
	env?: NodeJS.ProcessEnv;
	execPath?: string;
	platform?: NodeJS.Platform;
	packageRoot?: string;
}

/** Sets up `env` (process.env by default) so children can find Node and pi. */
export function prepareChildRuntime(options: ChildRuntimeOptions): void {
	const env = options.env ?? process.env;
	const execPath = options.execPath ?? process.execPath;
	const platform = options.platform ?? process.platform;

	const root = options.packageRoot ?? piPackageRoot();
	if (root && !env[PI_PACKAGE_ROOT_ENV]) env[PI_PACKAGE_ROOT_ENV] = root;

	if (isNodeBinary(execPath) || platform === "win32") return;
	const shim = join(options.binDir, "node");
	const content = nodeShim(execPath);
	let current: string | undefined;
	try {
		current = readFileSync(shim, "utf8");
	} catch {
		// Not written yet.
	}
	if (current !== content) {
		mkdirSync(options.binDir, { recursive: true });
		// Write beside it and rename, so a child starting now never sees half a script.
		const temporary = `${shim}.${process.pid}.tmp`;
		writeFileSync(temporary, content);
		chmodSync(temporary, 0o755);
		renameSync(temporary, shim);
	}
	const path = (env.PATH ?? "").split(delimiter).filter((entry) => entry && entry !== options.binDir);
	// Last, so a Node the user installed still wins in shells the agent opens.
	env.PATH = [...path, options.binDir].join(delimiter);
}
