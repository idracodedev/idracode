# Editor features

Idra is a full Code-OSS editor, so your extensions, themes and keybindings work as usual. On top of that it adds the following.

## Inline edits with Cmd+K

Select some lines and press **Cmd+K**. Describe the change and press Enter. The selected lines are rewritten in place and shown as a diff.

- **Cmd+Enter** accepts the edit.
- **Cmd+Backspace** rejects it.
- **Enter** with a new instruction asks for another change on top.
- **Esc** cancels or closes.

Cmd+K uses its own model, set under **Idra Settings › Models**. A fast model feels best. If you don't set one, it uses the agent's model.

## Autocomplete

Idra suggests code while you type. Press **Tab** to accept a suggestion. Autocomplete needs a model, set under **Idra Settings › Models**:

- A model with a fill-in-the-middle endpoint, such as Codestral from Mistral, fills in at the cursor. This is the fastest option.
- A chat model predicts your next edit from your recent ones.

Autocomplete runs on most pauses in typing, so pick a fast, cheap model. Under **Behavior** you can change how long it waits after you stop typing (300 ms by default). Lower feels faster and sends more requests. Run **Idra: Toggle Autocomplete** to turn it off or on.

## Agent view and code view

Press **Cmd+E** to switch between an agent-only layout and the code with the agent beside it. (This takes Cmd+E from **Find With Selection**, which stays in the Command Palette and can be rebound.)

With the Agent pane focused, **Cmd+Shift+]** and **Cmd+Shift+[** move to the next and previous agent. Agents in other projects keep running and show up in the **Projects** view.

## Pi in the terminal

Run **Idra: Open Agent in Terminal** to open Pi's own terminal interface on the current agent's session, inside the editor. It is the same session, so you can switch between the two.

Sessions are saved where Pi keeps them, so you can also resume an Idra agent from any terminal with `pi --resume`.

## Long conversations

The composer shows how full the model's context window is. Pi compacts automatically when it gets full. Click the usage indicator to compact now, optionally saying what the summary should keep.

## The harness view

The **Harness** view shows what makes an agent behave the way it does: the system prompt, context files such as `AGENTS.md`, tools, extensions, skills and settings, with an estimate of how many tokens they add to every request.

From there you can:

- Turn individual tools on or off for the agent.
- Edit the default prompt (`SYSTEM.md` replaces Pi's system prompt, `APPEND_SYSTEM.md` adds to it).
- Edit `AGENTS.md` instructions for yourself or for this project.
- **View Full System Prompt** or **Inspect Last Request** to see exactly what was sent to the model.
- **Reload Agent Harness** after changing these files.

## Pi packages

Pi packages bring extensions, skills, prompts and themes. Manage them under **Idra Settings › Packages**:

- Install by `npm:package-name`, a Git URL, or a local path, for every project or only this workspace.
- Search npm for Pi packages, or browse [pi.dev/packages](https://pi.dev/packages).
- Update or remove packages.

These are Pi's own settings, so the Pi CLI uses the same packages. New agents load package changes. Agents that are already running keep what they started with.
