/**
 * Git worktrees for agents: a checkout of its own per agent (or per
 * subagent), so agents working in one project at the same time don't edit
 * the same files.
 *
 * Worktrees live outside the project, under `root` (by default
 * ~/.hydra/worktrees/<repo>-<hash>/<name>), each on a branch `hydra/<name>`
 * started from the HEAD of the checkout that asked for it. A small registry
 * (`worktrees.json` in `root`) remembers which project each one belongs to,
 * so the workbench can show its agents under that project, and which
 * checkout its work is merged back into.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { WorktreeAction, WorktreeInfo, WorktreeStatus } from "./protocol.js";

interface WorktreeRecord extends WorktreeInfo {
	/** ISO date it was made. */
	created: string;
	/** The Hydra session that made it with `worktree_create`, if one did. */
	createdBy?: string;
	/** The subfolder of the repo the agent works in ("" for the top). */
	sub?: string;
	/** Set once it was merged, kept as a branch or discarded; its folder is gone. */
	removed?: boolean;
}

const BRANCH_PREFIX = "hydra/";
const GIT_TIMEOUT_MS = 60_000;

export class GitError extends Error {}

/** Runs git in `cwd`; rejects with git's own message. */
export function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
			if (err) reject(new GitError((stderr || err.message).trim()));
			else resolve(stdout);
		});
	});
}

/** Whether `path` is `dir` or inside it. */
export function isInside(dir: string, path: string): boolean {
	const rel = relative(dir, path);
	return !rel.startsWith("..") && !isAbsolute(rel);
}

/** A branch-safe name: lowercase words joined by dashes. */
export function slugify(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
}

export class Worktrees {
	private records: WorktreeRecord[];
	private readonly registry: string;

	constructor(private readonly root: string) {
		this.registry = join(root, "worktrees.json");
		this.records = this.load();
	}

	/** The top folder of the git checkout `cwd` is in, or undefined outside git. */
	async checkoutOf(cwd: string): Promise<string | undefined> {
		try {
			return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim() || undefined;
		} catch {
			return undefined;
		}
	}

	/** The worktree `path` is in (also one already removed), if Hydra made it. */
	find(path: string, options: { removed?: boolean } = {}): WorktreeRecord | undefined {
		return this.records.find((r) => (options.removed || !r.removed) && isInside(r.path, path));
	}

	/** The worktree `path` is in, as the workbench sees it. */
	infoOf(path: string): WorktreeInfo | undefined {
		const record = this.find(path);
		return record ? publicInfo(record) : undefined;
	}

	/** The project `cwd` belongs to: the project of the worktree it is in, else itself. */
	projectOf(cwd: string): string {
		return this.find(cwd, { removed: true })?.project ?? cwd;
	}

	/** Worktrees that exist now, of one project or all. */
	list(project?: string): WorktreeInfo[] {
		return this.records.filter((r) => !r.removed && (!project || r.project === project)).map(publicInfo);
	}

	/** Where agents of the project work in each of its worktrees. */
	folders(project: string): { cwd: string; worktree: WorktreeInfo }[] {
		return this.records.filter((r) => !r.removed && r.project === project).map((r) => ({ cwd: this.agentCwd(r), worktree: publicInfo(r) }));
	}

	private agentCwd(r: WorktreeRecord): string {
		return r.sub ? join(r.path, r.sub) : r.path;
	}

	/** Worktrees a session made with `worktree_create`. */
	madeBy(sessionId: string): WorktreeInfo[] {
		return this.records.filter((r) => !r.removed && r.createdBy === sessionId).map(publicInfo);
	}

	/**
	 * A new worktree for work started in `cwd`: a branch `hydra/<name>` from
	 * `base` (default: what `cwd` has checked out). Returns it with `cwd`, the
	 * folder in it that matches `cwd` (the same subfolder of the repo).
	 */
	async create(params: { cwd: string; name?: string; base?: string; createdBy?: string }): Promise<{ worktree: WorktreeInfo; cwd: string }> {
		const checkout = await this.checkoutOf(params.cwd);
		if (!checkout) throw new GitError(`${params.cwd} is not in a git repository, so it can't have a worktree.`);
		try {
			await git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		} catch {
			throw new GitError(`${basename(checkout)} has no commits yet; a worktree starts from a commit.`);
		}
		const base = params.base?.trim() || (await currentBranch(checkout)) || (await git(checkout, ["rev-parse", "HEAD"])).trim();
		const slug = slugify(params.name ?? "") || `agent-${randomBytes(3).toString("hex")}`;
		const repo = (await git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
		const repoTop = basename(repo) === ".git" ? dirname(repo) : repo;
		const folder = join(this.root, `${slugify(basename(repoTop)) || "repo"}-${createHash("sha1").update(repoTop).digest("hex").slice(0, 6)}`);

		let name = slug;
		for (let n = 2; (await branchExists(checkout, BRANCH_PREFIX + name)) || existsSync(join(folder, name)); n++) {
			name = `${slug}-${n}`;
		}
		const path = join(folder, name);
		const branch = BRANCH_PREFIX + name;
		mkdirSync(folder, { recursive: true });
		await git(checkout, ["worktree", "add", "-b", branch, path, base]);

		let sub = "";
		try {
			sub = relative(checkout, realpathSync(params.cwd));
		} catch {
			// cwd vanished; work at the top
		}
		if (sub.startsWith("..") || isAbsolute(sub)) sub = "";
		const record: WorktreeRecord = {
			path,
			branch,
			base,
			project: this.projectOf(params.cwd),
			target: checkout,
			created: new Date().toISOString(),
			...(sub ? { sub } : {}),
			...(params.createdBy ? { createdBy: params.createdBy } : {}),
		};
		this.records.push(record);
		this.save();
		return { worktree: publicInfo(record), cwd: this.agentCwd(record) };
	}

	/** What a worktree holds that its target doesn't: uncommitted files and commits on its branch. */
	async status(path: string): Promise<WorktreeStatus> {
		const record = this.require(path);
		const dirty = parseStatus(await git(record.path, ["status", "--porcelain", "-z", "--untracked-files=all"]));
		let commits = 0;
		try {
			commits = Number((await git(record.path, ["rev-list", "--count", `${record.base}..HEAD`])).trim()) || 0;
		} catch {
			// The base branch is gone; count nothing.
		}
		const into = (await currentBranch(record.target).catch(() => undefined)) ?? record.base;
		return { ...publicInfo(record), dirty, commits, into };
	}

	/**
	 * Ends a worktree. Uncommitted work is committed to its branch first
	 * (`message`) unless it is discarded.
	 * - `merge`: merges the branch into the target checkout, then removes the
	 *   worktree and the branch. A merge with conflicts is undone and fails.
	 * - `keep`: removes the worktree; the branch stays.
	 * - `discard`: removes the worktree and deletes the branch with its work.
	 * - `push`: pushes the branch to `origin` for a pull request; the worktree stays.
	 */
	async finish(path: string, action: WorktreeAction, message?: string): Promise<{ url?: string; summary: string }> {
		const record = this.require(path);
		if (action !== "discard") await this.commitAll(record, message);
		switch (action) {
			case "merge": {
				const into = (await currentBranch(record.target)) ?? "HEAD";
				const ahead = Number((await git(record.target, ["rev-list", "--count", `HEAD..${record.branch}`])).trim()) || 0;
				if (ahead > 0) {
					try {
						await git(record.target, ["merge", "--no-ff", "--no-edit", record.branch]);
					} catch (err) {
						const conflicts = (await git(record.target, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ""))
							.split("\n")
							.filter(Boolean);
						await git(record.target, ["merge", "--abort"]).catch(() => undefined);
						throw new GitError(
							conflicts.length > 0
								? `Merging ${record.branch} into ${into} conflicts in ${conflicts.join(", ")}. Nothing was merged; the worktree is still there.`
								: `Could not merge ${record.branch} into ${into}: ${(err as Error).message}`,
						);
					}
				}
				await this.remove(record, true);
				return { summary: ahead > 0 ? `Merged ${record.branch} into ${into}.` : `Nothing to merge; removed ${record.branch}.` };
			}
			case "keep":
				await this.remove(record, false);
				return { summary: `Removed the worktree; its work is on branch ${record.branch}.` };
			case "discard":
				await this.remove(record, true, true);
				return { summary: `Discarded ${record.branch} and its worktree.` };
			case "push": {
				await git(record.path, ["push", "--set-upstream", "origin", record.branch]);
				const remote = (await git(record.path, ["remote", "get-url", "origin"]).catch(() => "")).trim();
				const url = compareUrl(remote, record.base, record.branch);
				return { summary: `Pushed ${record.branch} to origin.`, ...(url ? { url } : {}) };
			}
		}
	}

	private async commitAll(record: WorktreeRecord, message: string | undefined): Promise<void> {
		if (parseStatus(await git(record.path, ["status", "--porcelain", "-z"])).length === 0) return;
		await git(record.path, ["add", "--all"]);
		const identity = (await git(record.path, ["config", "user.email"]).catch(() => "")).trim()
			? []
			: ["-c", "user.name=Hydra", "-c", "user.email=hydra@localhost"];
		await git(record.path, [...identity, "commit", "--no-verify", "-m", message?.trim() || `Work from ${record.branch}`]);
	}

	private async remove(record: WorktreeRecord, deleteBranch: boolean, force = false): Promise<void> {
		if (existsSync(record.path)) {
			await git(record.target, ["worktree", "remove", ...(force ? ["--force"] : []), record.path]);
		} else {
			await git(record.target, ["worktree", "prune"]).catch(() => undefined);
		}
		if (deleteBranch) await git(record.target, ["branch", force ? "-D" : "-d", record.branch]).catch(() => undefined);
		record.removed = true;
		this.save();
	}

	private require(path: string): WorktreeRecord {
		const record = this.records.find((r) => !r.removed && r.path === path);
		if (!record) throw new GitError(`${path} is not a Hydra worktree.`);
		return record;
	}

	private load(): WorktreeRecord[] {
		try {
			const value = JSON.parse(readFileSync(this.registry, "utf8"));
			return Array.isArray(value) ? value.filter((r) => r && typeof r.path === "string" && typeof r.branch === "string") : [];
		} catch {
			return [];
		}
	}

	private save(): void {
		mkdirSync(this.root, { recursive: true });
		writeFileSync(this.registry, JSON.stringify(this.records, null, "\t"));
	}
}

function publicInfo(r: WorktreeRecord): WorktreeInfo {
	return { path: r.path, branch: r.branch, base: r.base, project: r.project, target: r.target };
}

async function currentBranch(cwd: string): Promise<string | undefined> {
	try {
		return (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || undefined;
	} catch {
		return undefined;
	}
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
	try {
		await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
		return true;
	} catch {
		return false;
	}
}

/** Paths from `git status --porcelain -z` (renames give the new path). */
function parseStatus(out: string): string[] {
	const paths: string[] = [];
	const parts = out.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (entry.length < 4) continue;
		paths.push(entry.slice(3));
		if (entry[0] === "R" || entry[0] === "C") i++; // the old path follows
	}
	return paths;
}

/** A "open a pull request" page for GitHub, GitLab and Bitbucket remotes. */
export function compareUrl(remote: string, base: string, branch: string): string | undefined {
	const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(remote.trim());
	if (!m) return undefined;
	const [, host, repo] = m;
	const b = encodeURIComponent(base);
	const h = encodeURIComponent(branch);
	if (host.includes("github")) return `https://${host}/${repo}/compare/${b}...${h}?expand=1`;
	if (host.includes("gitlab")) return `https://${host}/${repo}/-/merge_requests/new?merge_request[source_branch]=${h}&merge_request[target_branch]=${b}`;
	if (host.includes("bitbucket")) return `https://${host}/${repo}/pull-requests/new?source=${h}&dest=${b}`;
	return undefined;
}
