#!/usr/bin/env node
// Copies packages/hydra-pi-host and its production dependencies into one
// folder of real files with a flat node_modules, for the packaged app to ship
// at app/node_modules/hydra-pi-host.
//
// The app's own packager only collects vscode's lockfile packages, and pnpm's
// layout is symlinks into a store, so neither carries the pi host over. This
// takes the exact versions pnpm installed, hoists each to the top where it can
// (nesting it under its dependent where versions clash), and then checks that
// Node resolution from every copied package finds the version pnpm had.
//
//   node scripts/fork/stage-pi-host.mjs <out-dir>
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const hostDir = join(repo, 'packages/hydra-pi-host');
const out = resolve(process.argv[2] ?? die('usage: stage-pi-host.mjs <out-dir>'));

function die(message) {
	console.error('stage-pi-host: ' + message);
	process.exit(1);
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

/** Where Node, starting in `from` (a real folder), finds package `name`: its real folder. */
function lookup(from, name) {
	for (let current = from; ; current = dirname(current)) {
		const candidate = join(current, 'node_modules', name);
		if (existsSync(join(candidate, 'package.json'))) {
			return realpathSync(candidate);
		}
		if (dirname(current) === current) {
			return undefined;
		}
	}
}

/** The packages `realDir` needs at run time, with the real folders pnpm resolved them to. */
function dependenciesOf(realDir) {
	const pkg = readJson(join(realDir, 'package.json'));
	const found = [];
	const optional = new Set([...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependenciesMeta ?? {})]);
	for (const name of new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])) {
		const real = lookup(realDir, name);
		if (real) {
			found.push({ name, real });
		} else if (!optional.has(name) && !(pkg.peerDependencies ?? {})[name]) {
			die(`${pkg.name} needs ${name}, which is not installed. Run pnpm install at the repository root.`);
		}
	}
	return found;
}

if (!existsSync(join(hostDir, 'dist/index.js'))) {
	die('packages/hydra-pi-host/dist is missing. Build it first: pnpm --filter hydra-pi-host build');
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Placed packages: their folder under `out` → the real folder they came from.
const placed = new Map([[out, hostDir]]);
const queue = [{ at: out, real: hostDir }];
while (queue.length) {
	const { at, real } = queue.shift();
	for (const dep of dependenciesOf(real)) {
		// What Node would find from `at` among what is placed so far.
		let seen;
		for (let current = at; ; current = dirname(current)) {
			const candidate = join(current, 'node_modules', dep.name);
			if (placed.has(candidate)) {
				seen = candidate;
				break;
			}
			if (current === out) {
				break;
			}
		}
		if (seen && placed.get(seen) === dep.real) {
			continue;
		}
		const top = join(out, 'node_modules', dep.name);
		const target = !seen && !placed.has(top) ? top : join(at, 'node_modules', dep.name);
		if (placed.has(target)) {
			die(`two versions of ${dep.name} want ${relative(out, target)}`);
		}
		placed.set(target, dep.real);
		queue.push({ at: target, real: dep.real });
	}
}

// Copy each package's own files: pnpm keeps its dependencies outside it.
for (const [at, real] of placed) {
	cpSync(real, at, {
		recursive: true,
		dereference: true,
		filter: source => {
			const rel = relative(real, source);
			const top = rel.split(/[\\/]/)[0];
			if (top === 'node_modules') {
				return false;
			}
			if (real === hostDir) {
				return rel === '' || top === 'dist' || rel === 'package.json';
			}
			return true;
		},
	});
}

// Every package must find, from where it now is, the version pnpm gave it.
let checked = 0;
for (const [at, real] of placed) {
	for (const dep of dependenciesOf(real)) {
		const found = lookup(at, dep.name);
		const wanted = readJson(join(dep.real, 'package.json')).version;
		const got = found && readJson(join(found, 'package.json')).version;
		if (got !== wanted) {
			die(`${relative(out, at) || 'hydra-pi-host'} would load ${dep.name}@${got ?? 'nothing'}, not ${wanted}`);
		}
		checked++;
	}
}

let bytes = 0;
const count = dir => {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		const info = statSync(path);
		if (info.isDirectory()) {
			count(path);
		} else {
			bytes += info.size;
		}
	}
};
count(out);
console.log(`staged hydra-pi-host with ${placed.size - 1} packages (${(bytes / 1e6).toFixed(1)} MB), ${checked} dependencies checked, in ${out}`);
