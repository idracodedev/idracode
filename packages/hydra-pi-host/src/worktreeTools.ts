/**
 * `worktree_create` and `worktree_finish`: let an agent (typically an
 * orchestrator) give subagents a git worktree of their own, by passing the
 * worktree's path as the subagent's `cwd`, and merge, keep or drop their
 * work afterwards. The agent decides per task; nothing is automatic.
 *
 * `worktree_create` only adds a folder and a branch, so it never asks.
 * `worktree_finish` changes branches or drops work, so it goes through
 * Hydra's permissions like any other tool that isn't read-only.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorktreeAction } from "./protocol.js";
import { isInside, type Worktrees } from "./worktrees.js";

export const WORKTREE_CREATE_TOOL = "worktree_create";
export const WORKTREE_FINISH_TOOL = "worktree_finish";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
const ACTIONS: readonly WorktreeAction[] = ["merge", "keep", "discard"];

export function registerWorktreeTools(
	pi: ExtensionAPI,
	worktrees: Worktrees,
	deps: { sessionId: () => string; /** Whether a Hydra agent works in `path`. */ inUse: (path: string) => boolean },
): void {
	pi.registerTool({
		name: WORKTREE_CREATE_TOOL,
		label: "Create worktree",
		description:
			"Create a git worktree: a separate checkout of this repository on a new branch `hydra/<name>`, started from what is " +
			"checked out here. Use it to let a subagent work in parallel without touching the files of this checkout or of other " +
			"subagents: pass the returned path as the subagent's `cwd`. Several subagents may share one worktree when their work " +
			"belongs together. Uncommitted changes here are not copied over. When the work is done, end it with worktree_finish.",
		promptSnippet: "worktree_create: a separate git checkout on a new branch, to give a subagent as its cwd",
		promptGuidelines: [
			"Only create worktrees when parallel agents would otherwise edit the same files; a single agent, or agents that only read, can work here.",
		],
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Short name for the branch and folder, e.g. 'fix-login'." },
				base: { type: "string", description: "Branch or commit to start from. Defaults to the branch checked out here." },
			},
		} as never,
		// It adds a folder and a branch and changes nothing that exists: no need to ask.
		annotations: { readOnlyHint: true },
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const { name, base } = params as { name?: string; base?: string };
			try {
				const { worktree, cwd } = await worktrees.create({ cwd: ctx.cwd, name, base, createdBy: deps.sessionId() });
				return text(
					`Created worktree ${worktree.path} on branch ${worktree.branch} (from ${worktree.base}).\n` +
						`Give a subagent cwd: ${cwd}\n` +
						`When it is done, call ${WORKTREE_FINISH_TOOL} with path: ${worktree.path}.`,
				);
			} catch (err) {
				return text(`Could not create a worktree: ${(err as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: WORKTREE_FINISH_TOOL,
		label: "Finish worktree",
		description:
			"End a worktree made with worktree_create. Uncommitted work in it is committed to its branch first (with `message`), " +
			"except on discard. `merge` merges the branch into this checkout and removes the worktree and branch; `keep` removes " +
			"the worktree but keeps the branch for the user; `discard` deletes both with all their work. A merge with conflicts " +
			"is undone and reported; the worktree stays, so you can resolve it there and try again. Run the subagents to the end " +
			"first: nothing may still be working in the worktree.",
		promptSnippet: "worktree_finish: merge, keep (as a branch) or discard a worktree made with worktree_create",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "The worktree's path, as worktree_create returned it." },
				action: { type: "string", enum: [...ACTIONS], description: "merge, keep or discard." },
				message: { type: "string", description: "Commit message for uncommitted work in the worktree." },
			},
			required: ["path", "action"],
		} as never,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const { path, action, message } = params as { path: string; action: WorktreeAction; message?: string };
			if (!ACTIONS.includes(action)) return text(`Unknown action ${String(action)}: use merge, keep or discard.`);
			const record = worktrees.find(path);
			if (!record || record.path !== path) return text(`${path} is not a worktree Hydra made. Use the path worktree_create returned.`);
			if (record.project !== worktrees.projectOf(ctx.cwd)) return text(`${path} belongs to another project (${record.project}).`);
			if (isInside(path, ctx.cwd)) return text("You are working inside that worktree; only the agent that made it can finish it.");
			if (deps.inUse(path)) return text(`A Hydra agent is open in ${path}. It has to be closed first; ask the user.`);
			try {
				return text((await worktrees.finish(path, action, message)).summary);
			} catch (err) {
				return text((err as Error).message);
			}
		},
	});
}
