# Agent worktrees

A worktree gives an agent its own checkout of your Git repository, on its own branch. The agent edits files there, so you can keep working in your checkout, or run several agents in one project without them editing the same files.

## Give an agent a worktree

In a Git repository, the composer of a new agent shows a worktree chip. Click it to choose whether this agent gets its own worktree. To set a default for every new agent, go to **Idra Settings › Behavior** and pick one:

- **Off** (default): agents work in your checkout.
- **Ask for each new agent**: Idra asks when you send the first message.
- **Always**: every new agent in a Git repository gets a worktree.

Each worktree starts from your checkout's current `HEAD`, on a new branch named `hydra/<name>`. It lives outside your project, under `~/.hydra/worktrees/`. The `hydra` names come from Idra's earlier name and will change in a later release.

While the agent works, the chip shows its branch, and the agent appears under its project in the **Projects** view. Its changes can be [reviewed](reviewing-changes.md) as usual.

## Finish a worktree

Click the branch chip, or run **Finish Worktree**, and choose how it ends:

| Choice | What happens |
| --- | --- |
| **Merge into** your branch | Commits what is left, merges the branch into the checkout it started from, then removes the worktree and the branch. |
| **Keep Branch** | Commits what is left and removes the worktree. The branch stays so you can merge it later. |
| **Push and Open Pull Request** | Commits what is left, pushes the branch and opens the page to create a pull request. The worktree stays. |
| **Discard** | Deletes the worktree and the branch with all their work. This can't be undone. |

Before it finishes, Idra tells you if changed files haven't been reviewed yet and if agents working in the worktree will be closed.

If a merge conflicts, nothing is merged: Idra lists the conflicting files and leaves the worktree in place, so you can resolve it and try again.

## Worktrees for subagents

An agent can also create worktrees for its own subagents with the `worktree_create` and `worktree_finish` tools, for example to let several subagents work in parallel. Creating a worktree never asks for permission. Finishing one goes through your [permission mode](permissions-and-spending.md) like any other tool that changes things.
