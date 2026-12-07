# Troubleshooting and known limits

## macOS says Idra can't be opened

The preview isn't notarized by Apple yet. Open Idra once, then go to **System Settings › Privacy & Security** and click **Open Anyway**. You only need to do this once per version.

## The first agent takes a while to start

The first time an agent starts, Pi installs the packages listed in your Pi settings (`~/.pi/agent/settings.json` and the project's `.pi/settings.json`). Later agents start faster.

## No models to pick

Only models from providers with a key or login are offered. Add one under **Idra Settings › Providers**. See [Your first agent](getting-started.md#2-connect-a-model-provider).

## "The agent process restarted"

If the background process that runs Pi restarts, your next message starts a new session. The old session is saved, so you can reopen it from **Show Agents**.

## Inspect what the agent sees

To see why an agent did something, open the **Harness** view and use **Inspect Last Request** or **View Full System Prompt**. See [The harness view](editor-features.md#the-harness-view).

## Some names still say Hydra

Idra used to be called Hydra Code. Some names still use it, such as worktree branches (`hydra/<name>`) and the folder they live in (`~/.hydra/worktrees/`). They will be renamed in a later release.

## Known limits

- **Apple silicon only.** There is no Intel, Windows or Linux build yet.
- **No automatic updates.** Install new releases from the [releases page](https://github.com/idracodedev/idracode/releases).
- **Spending limits react late for subagents.** Limits are checked when the main agent's model replies, so a long background subagent run can go past a limit before anything stops it.
- **Closed sessions are missing from spend totals.** Background runs from a closed session that the agent never waited for aren't counted in today's or the project's spend.
- **Subagent check labels aren't saved.** How a subagent's command was checked is shown while the session is open, but not after it is closed and reopened.
- **Cmd+L and the agent start screen** from the design are not built yet.

## Get help

[Open an issue on GitHub](https://github.com/idracodedev/idracode/issues) with your Idra version (**Idra › About Idra Code**), what you did, and what happened. Don't paste API keys or the contents of `~/.pi/agent/auth.json`.
