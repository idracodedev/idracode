/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { basename } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IPiHostService, LiveSession, WorktreeAction, WorktreeInfo } from '../../../../platform/hydra/common/piHost.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IHydraAgentChanges } from './agentChanges.js';

/** The project an agent belongs to: the repository folder, also for an agent in a worktree. */
export function projectOf(agent: { cwd: string; worktree?: WorktreeInfo }): string {
	return agent.worktree?.project ?? agent.cwd;
}

/** Codicon-free short label for a worktree's branch, as chips and rows show it. */
export function branchLabel(worktree: WorktreeInfo): string {
	return worktree.branch.replace(/^hydra\//, '');
}

export interface WorktreeServices {
	readonly piHost: IPiHostService;
	readonly quickInput: IQuickInputService;
	readonly dialog: IDialogService;
	readonly notifications: INotificationService;
	readonly opener: IOpenerService;
	readonly changes: IHydraAgentChanges;
}

/**
 * Ask how a worktree ends (merge, keep the branch, push for a pull request,
 * discard) and do it. Warns first about changes the user hasn't reviewed and
 * agents still open in it, which are closed with it. Returns whether the
 * worktree is gone.
 */
export async function finishWorktree(services: WorktreeServices, worktree: WorktreeInfo, agents: readonly LiveSession[]): Promise<boolean> {
	const { piHost, quickInput, dialog, notifications, opener, changes } = services;
	let status;
	try {
		status = await piHost.call('worktreeStatus', { path: worktree.path });
	} catch (err) {
		notifications.error(err instanceof Error ? err.message : String(err));
		return false;
	}
	const target = basename(status.target);
	const work = [
		status.commits > 0 ? localize('hydra.wtCommits', "{0} commits", status.commits) : undefined,
		status.dirty.length > 0 ? localize('hydra.wtDirty', "{0} uncommitted files", status.dirty.length) : undefined,
	].filter(Boolean).join(', ') || localize('hydra.wtNoWork', "no changes");

	type Item = IQuickPickItem & { action: WorktreeAction };
	const items: Item[] = [
		{ action: 'merge', label: localize('hydra.wtMerge', "Merge into {0}", status.into), description: target, detail: localize('hydra.wtMergeDetail', "Commit what is left, merge {0} into {1} and remove the worktree and branch.", status.branch, status.into) },
		{ action: 'keep', label: localize('hydra.wtKeep', "Keep Branch"), detail: localize('hydra.wtKeepDetail', "Commit what is left and remove the worktree; {0} stays for you to merge later.", status.branch) },
		{ action: 'push', label: localize('hydra.wtPush', "Push and Open Pull Request"), detail: localize('hydra.wtPushDetail', "Commit what is left, push {0} and open the page to create a pull request. The worktree stays.", status.branch) },
		{ action: 'discard', label: localize('hydra.wtDiscard', "Discard"), detail: localize('hydra.wtDiscardDetail', "Delete the worktree and {0} with all their work.", status.branch) },
	];
	const picked = await quickInput.pick(items, {
		title: localize('hydra.wtFinishTitle', "Finish {0} ({1})", status.branch, work),
		placeHolder: localize('hydra.wtFinishPlaceholder', "How should this worktree end?"),
		matchOnDetail: true,
	});
	if (!picked) {
		return false;
	}

	// Agent edits in the worktree the user hasn't reviewed yet.
	const unreviewed = changes.files.filter(uri => isUnder(worktree.path, uri));
	const open = agents.filter(a => isUnder(worktree.path, URI.file(a.cwd)));
	const details: string[] = [];
	if (unreviewed.length > 0 && picked.action !== 'discard') {
		details.push(localize('hydra.wtUnreviewed', "{0} changed files haven't been reviewed in the Agent Changes list.", unreviewed.length));
	}
	if (open.length > 0 && picked.action !== 'push') {
		details.push(localize('hydra.wtOpenAgents', "{0} agents working there will be closed.", open.length));
	}
	if (picked.action === 'discard' && (status.commits > 0 || status.dirty.length > 0)) {
		details.push(localize('hydra.wtDiscardWork', "Its work ({0}) is deleted and can't be recovered.", work));
	}
	if (details.length > 0 || picked.action === 'discard') {
		const { confirmed } = await dialog.confirm({
			type: picked.action === 'discard' ? 'warning' : 'info',
			message: picked.label + '?',
			detail: details.join('\n'),
			primaryButton: picked.action === 'discard' ? localize('hydra.wtDiscardButton', "&&Discard") : localize('hydra.wtContinue', "&&Continue"),
		});
		if (!confirmed) {
			return false;
		}
	}
	try {
		const result = await piHost.call('finishWorktree', { path: worktree.path, action: picked.action, closeAgents: picked.action !== 'push' });
		if (result.url) {
			await opener.open(URI.parse(result.url), { openExternal: true });
		}
		notifications.notify({ severity: Severity.Info, message: result.summary });
		return picked.action !== 'push';
	} catch (err) {
		notifications.notify({ severity: Severity.Warning, message: err instanceof Error ? err.message : String(err) });
		return false;
	}
}

function isUnder(dir: string, uri: URI): boolean {
	return uri.scheme === 'file' && (uri.fsPath === dir || uri.fsPath.startsWith(dir + '/'));
}
