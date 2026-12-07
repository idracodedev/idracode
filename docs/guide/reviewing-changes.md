# Reviewing changes and checkpoints

Idra tracks every file the agent changes, whether it used its edit tools or ran a shell command. You review those changes in the editor, where the code lives.

## Keep or undo a hunk

Each change the agent made shows up inline in the file, with the old lines struck through and the new lines highlighted. Every hunk has two buttons:

- **Keep** accepts the change.
- **Undo** puts those lines back as they were.

Until you keep or undo a change, it waits for review. If the agent edits the same file again, the new edits are added to what is waiting.

## Keep or undo a file, or everything

The **Agent changes** list shows each file the agent changed and how many changes wait in it. From there you can:

- Open a file to review its hunks.
- **Keep file** or **Undo file** to decide for the whole file at once.
- Keep or undo every change the agent made in one step.

## Changes made by shell commands

Before and after each shell command the agent runs, Idra takes a snapshot of the workspace in a private Git repository outside your project. Comparing the two shows which files the command changed, so those changes can be reviewed and undone like the rest. Your project's own `.gitignore` applies, and its `.git` folder is never touched.

## Restore files to an earlier message

Every message you send is a checkpoint. Hover one of your messages in the transcript and click the restore button (**Restore files to before this message**). It appears on messages after which the agent changed files. Every file the agent changed since then goes back to how it was, whether it changed it with its tools or with shell commands. The conversation stays as it is, so you can ask for a different approach.

Stop the agent before restoring. Checkpoints are saved with the session, so they survive closing and reopening it. Checkpoint data that hasn't been used for 30 days is deleted.

> Restoring puts back the agent's files. If you edited the same files yourself after that message, check the result before you continue.

## Related

- [Agent worktrees](worktrees.md) keep a longer task's changes on their own branch.
- [Permissions](permissions-and-spending.md) decide which edits and commands need your approval first.
