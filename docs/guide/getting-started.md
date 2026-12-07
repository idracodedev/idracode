# Your first agent

This page takes you from a fresh install to a reviewed agent edit. It assumes you have [installed Idra](install.md).

## 1. Bring your setup over (optional)

On first launch, Idra offers to import your setup from VS Code, Cursor, VSCodium or Windsurf. You can also run **Idra: Import Settings from VS Code or Cursor...** from the Command Palette at any time. You choose which parts to bring over: settings, keybindings, snippets, recent projects and extensions. Extensions are installed from Open VSX, so a few Marketplace-only ones may be missing. Settings you have already changed in Idra are kept.

## 2. Connect a model provider

Click the gear in the Agent pane, or run **Idra: Open Settings**. The **Providers** section lists every provider Pi knows about. For each one you can:

- **Sign in with a subscription**, if Pi supports it for that provider. This works like Pi's `/login` and saves the login in `~/.pi/agent/auth.json`, so the Pi CLI is signed in too.
- **Add an API key.** Idra stores it in the macOS keychain. It also saves it to Pi's `~/.pi/agent/auth.json`, so subagents and `pi` in a terminal can use it too, the same as a key you add with the Pi CLI.

If you already use the Pi CLI, you don't have to do anything: logins in `~/.pi/agent/auth.json` and provider environment variables are picked up.

Then pick a default model under **Models**. Only models from providers you have a key or login for are listed. Model requests go straight to your provider and are billed by it.

## 3. Start an agent

Open a project folder, then run **Idra: Focus Agent** or click **+** in the Agent pane. Type what you want and press Enter. Shift+Enter adds a new line, and Esc stops the agent.

By default the agent knows which file you have open, where the cursor is, what you've selected and which other tabs are open. You can turn this off under **Behavior** in Idra Settings.

File names in the agent's answers are links. Click one to open the file beside the agent, or Cmd+click to open it in a full editor.

## 4. Pick up a Pi session

Idra saves agent sessions where Pi keeps them. A session you started with `pi` in the terminal shows up in Idra, and one you started in Idra can be resumed with `pi --resume`.

- Click the history icon in the Agent pane (**Idra: Show Agents**) to see saved sessions for this project. Select one to reopen it with its transcript.
- The **Projects** view lists folders with Pi sessions, their agents, and what they have spent.
- Hide old agents from these lists with the hide button. Restore them from **Hidden agents…** at the end of the list. Hiding doesn't delete anything.

## 5. Review what changed

When the agent edits files, each change shows up inline in the editor with **Undo** and **Keep** buttons, and the files are listed under **Agent changes**. Keep the hunks you want and undo the rest. See [Reviewing changes and checkpoints](reviewing-changes.md) for everything you can do there.

## Next

- Let a bigger task run on its own branch with [agent worktrees](worktrees.md).
- Decide how much the agent may do without asking in [Permissions, subagents and spending](permissions-and-spending.md).
- Try `Cmd+K` and autocomplete in [Editor features](editor-features.md).
