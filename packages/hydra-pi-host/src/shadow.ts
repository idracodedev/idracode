/**
 * Snapshots of a whole workspace, to see which files a shell command changed.
 *
 * A private git repository per workspace (under the agent dir, never inside
 * the workspace) records the work tree as a git tree before and after each
 * bash call. Comparing the two trees gives the files the command changed,
 * and the "before" tree holds their old content. The workspace's own
 * .gitignore files apply, and the workspace's own .git is never touched.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

/** Paths left out on top of the workspace's .gitignore: big, generated, never reviewed. */
const EXCLUDES = ["node_modules/", ".git/", "*.log", ".DS_Store"];

export interface ShellChange {
	/** Absolute path. */
	path: string;
	/** Content before the command; null when the file did not exist. */
	before: string | null;
	/** Binary or larger than `maxBytes`: content left out. */
	tooLarge?: boolean;
}

export class ShadowRepo {
	private readonly gitDir: string;
	private ready?: Promise<void>;
	/** git locks the index: one snapshot at a time. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly cwd: string,
		baseDir: string,
		/** `exclude`: folders to leave out, such as the agent dir when it is inside the workspace. */
		private readonly options: { maxBytes?: number; timeoutMs?: number; exclude?: string[] } = {},
	) {
		const id = createHash("sha1").update(cwd).digest("hex").slice(0, 16);
		this.gitDir = join(baseDir, id);
	}

	/** The work tree now, as a git tree id. Undefined when git is missing or too slow. */
	snapshot(): Promise<string | undefined> {
		const run = this.queue.then(async () => {
			try {
				await (this.ready ??= this.init());
				// A git killed by the timeout leaves its lock behind; snapshots run one at a time, so no lock is live.
				rmSync(join(this.gitDir, "index.lock"), { force: true });
				// The first snapshot hashes the whole workspace; later ones only what changed.
				await this.git(["add", "--all", "--ignore-errors", "."], undefined, this.options.timeoutMs ?? 60_000);
				return (await this.git(["write-tree"])).trim();
			} catch {
				return undefined;
			}
		});
		this.queue = run;
		return run;
	}

	/** Files that differ between two snapshots, with their content in `before`. */
	async changes(before: string, after: string): Promise<ShellChange[]> {
		if (before === after) return [];
		const out = await this.git(["diff-tree", "-r", "--no-renames", "--name-status", "-z", before, after]);
		const fields = out.split("\0").filter(Boolean);
		const changes: ShellChange[] = [];
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const status = fields[i] as string;
			const rel = fields[i + 1] as string;
			const path = join(this.cwd, rel);
			if (status.startsWith("A")) {
				changes.push({ path, before: null });
				continue;
			}
			try {
				const size = Number((await this.git(["cat-file", "-s", `${before}:${rel}`])).trim());
				if (size > (this.options.maxBytes ?? 2 * 1024 * 1024)) {
					changes.push({ path, before: null, tooLarge: true });
					continue;
				}
				const content = await this.git(["cat-file", "blob", `${before}:${rel}`], "buffer");
				changes.push(content.includes(0) ? { path, before: null, tooLarge: true } : { path, before: content.toString("utf8") });
			} catch {
				// A nested repository (a gitlink, not a file), or gone from the object store: nothing to review.
			}
		}
		return changes;
	}

	private async init(): Promise<void> {
		if (!existsSync(join(this.gitDir, "HEAD"))) {
			mkdirSync(this.gitDir, { recursive: true });
			await this.git(["init", "--quiet"]);
			await this.git(["config", "core.autocrlf", "false"]);
			await this.git(["config", "core.quotepath", "false"]);
			mkdirSync(join(this.gitDir, "info"), { recursive: true });
			const inside = [this.gitDir, ...(this.options.exclude ?? [])]
				.map((dir) => relative(this.cwd, dir))
				.filter((rel) => rel && !rel.startsWith("..") && !isAbsolute(rel))
				.map((rel) => `/${rel.split("\\").join("/")}/`);
			writeFileSync(join(this.gitDir, "info", "exclude"), `${[...EXCLUDES, ...inside].join("\n")}\n`);
		}
	}

	private git(args: string[], encoding?: undefined, timeoutMs?: number): Promise<string>;
	private git(args: string[], encoding: "buffer"): Promise<Buffer>;
	private git(args: string[], encoding?: "buffer", timeoutMs?: number): Promise<string | Buffer> {
		return new Promise((resolve, reject) => {
			execFile(
				"git",
				args,
				{
					cwd: this.cwd,
					env: {
						...process.env,
						GIT_DIR: this.gitDir,
						GIT_WORK_TREE: this.cwd,
						GIT_INDEX_FILE: join(this.gitDir, "index"),
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_TERMINAL_PROMPT: "0",
					},
					encoding: encoding === "buffer" ? "buffer" : "utf8",
					maxBuffer: 64 * 1024 * 1024,
					timeout: timeoutMs ?? this.options.timeoutMs ?? 15_000,
				},
				(err, stdout) => (err ? reject(err) : resolve(stdout)),
			);
		});
	}
}
