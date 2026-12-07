# Hydra Code — Design

An agent-first code editor: a fork of VS Code (Code-OSS) with the **pi** coding agent built in as the
editor's native agent runtime. It is not a VS Code extension that talks to pi. pi runs inside the
product, the editor is a set of tools pi can use, and every part of the harness can be edited by the
user.

Grounded against pi `1.6.0` (`@earendil-works/pi-coding-agent`): SDK (`createAgentSession`,
`AgentSessionRuntime`, `ModelRuntime`, `DefaultResourceLoader`, `DefaultPackageManager`,
`session.bindExtensions({ uiContext })`), extension API, packages, and the JSONL session format.

---

## 1. Goals and non-goals

**Goals**

1. **Agent-first.** The app opens on agents and projects, not on an empty editor. You can work in
   an agent-only view and open the code from there without switching windows or losing the session.
2. **Full pi integration.** pi sessions, extensions, skills, prompt templates, themes, providers and
   packages all work as they do in the pi CLI, and use the same `~/.pi/agent` directory, so a
   session started in the terminal shows up in Hydra and the other way round.
3. **Editable harness.** System prompt, tools, extensions, models, compaction and even the pi
   version itself can be changed, per user, per project, or per agent.
4. **Full VS Code.** Every editor feature and extension keeps working (Open VSX marketplace,
   debuggers, LSPs, remote development, notebooks).
5. **Bring your own key.** No Hydra account and no Hydra-hosted models. Users connect providers
   with API keys or the provider's own OAuth sign-in, through pi.
6. **Cursor-style editor features:** `Cmd+L` (add selection to agent), `Cmd+K` (inline edit of the
   selection only), and fast AI autocomplete.

**Non-goals (v1)**

- Hosted models, accounts, billing, or cloud sync.
- A proprietary autocomplete model. Autocomplete uses whatever BYOK model the user picks.
- Using the Microsoft extension marketplace (its terms forbid it for forks). Use Open VSX.

---

## 2. Architecture

```
┌──────────────────────────── Electron main process ─────────────────────────────┐
│  VS Code main (windows, lifecycle, updates)                                     │
│  + HydraPiHostService ── spawns/supervises ──┐                                  │
└──────────────────────────────────────────────┼──────────────────────────────────┘
                                               │ MessagePort (JSON-RPC)
┌──────────────── Pi Host (Electron utilityProcess, Node) ───────────────────────┐
│  pi SDK (pinned or user-selected version)                                       │
│  ├─ ModelRuntime          (providers, keys from OS keychain via setRuntimeApiKey)│
│  ├─ DefaultPackageManager (pi install/remove/update)                            │
│  ├─ AgentRegistry: Map<agentId, AgentSessionRuntime>  (one per running agent)   │
│  ├─ ProjectIndex          (reads ~/.pi/agent/sessions, grouped by cwd)          │
│  ├─ builtin:hydra-editor  pi extension → editor tools, context, checkpoints     │
│  └─ Quick paths: InlineEdit (Cmd+K) and Completion (Tab) using pi-ai directly    │
└──────────────────────────────────────────────┬──────────────────────────────────┘
                                               │ MessagePort per window
┌──────────────── Workbench (renderer) ─────────┴─────────────────────────────────┐
│  Hydra contributions (in src/vs/workbench/contrib/hydra/*, not an extension):   │
│   Agent Home · Agent Panel · Composer · Inline Edit widget · Completion provider│
│   Diff review · Harness editor · Pi Packages view · Providers & Keys settings   │
│  Normal VS Code parts: editor, explorer, SCM, terminal, debug, ...              │
└──────────────────────────────────────────────┬──────────────────────────────────┘
                                               │ existing VS Code RPC
┌──────────────── Extension Host ───────────────┴─────────────────────────────────┐
│  Regular VS Code extensions + `vscode.hydra` proposed API                       │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### Why a separate Pi Host process

- Agents keep running when a window closes or reloads; the Agent Home can show live status for
  every project.
- pi extensions run arbitrary code with full permissions. Putting them in their own process keeps
  a crash or a busy loop out of the renderer and out of the VS Code extension host.
- The same host can serve several windows; an agent can move from the agent-only view into a
  project window without restarting.

### Why the SDK and not RPC mode

pi RPC mode is a good fit for external clients but is limited for UI: `ctx.ui.custom()`,
custom editors, autocomplete providers, header/footer and themes are no-ops over RPC. With the SDK
in-process we call `session.bindExtensions({ uiContext })` with our own `ExtensionUIContext`, so
pi extension UI renders as native workbench UI (see §8). We also get direct access to
`SessionManager`, `ModelRuntime` and `DefaultPackageManager`.

**Fallback:** the Pi Host interface is defined as a small JSON-RPC protocol of our own. A second
implementation that drives `pi --mode rpc` as a child process can be swapped in for users who
want to run an unmodified pi binary or a pi on a remote machine.

### pi version management

- Hydra ships a pinned pi version, loaded inside the Pi Host.
- Setting `hydra.pi.runtime`: `"bundled"` (default) | `"managed"` (use the user's
  `~/.pi/agent/install/current-version`) | an absolute path to a local pi checkout (pi-mono
  fork). This is the deepest level of "edit the harness": run your own fork of pi.
- The Pi Host checks the SDK version against the protocol range it supports and shows a clear
  warning if the API has drifted.

---

## 3. Data model

| Concept | Source of truth | Notes |
|---|---|---|
| **Project** | A folder (cwd). Discovered from pi's session directory (sessions are grouped by working directory) plus VS Code's recent workspaces plus projects added by hand | Stored in `~/.hydra/projects.json` with pin, name, color, last opened |
| **Agent** | A pi session file (JSONL tree) + Hydra metadata (`appendEntry("hydra", …)`) | Name via `pi.setSessionName`; status = live state from the Pi Host or `idle` |
| **Harness profile** | A pi agent directory (`agentDir`) + settings overlay | Default profile = `~/.pi/agent`. Others live in `~/.hydra/harnesses/<name>/` |
| **Worktree** (optional) | git worktree per agent | Lets several agents edit the same repo in parallel without collisions |

Because the session files are pi's own, nothing is locked in: `pi --session <file>` in a terminal
continues an agent started in Hydra.

---

## 4. Agent Home (startup screen)

The app opens on Agent Home instead of the Welcome page.

```
┌ Hydra ─────────────────────────────────────────────────────────────────────┐
│ ⌘P Search projects and agents…                        [+ New agent] [⚙]   │
├───────────────────────┬────────────────────────────────────────────────────┤
│ PROJECTS              │ hydra-harness                         ~/dev/…      │
│ ● hydra-harness   3   │ ┌──────────────────────────────────────────────┐   │
│   gigantisch-bot  5   │ │ ● Fix runner retry logic     running · 2m    │   │
│   website         1   │ │ ◐ Add RPC transport          needs input     │   │
│   + Add folder        │ │ ○ Refactor session store     idle · 3h       │   │
│                       │ └──────────────────────────────────────────────┘   │
│ RUNNING (2)           │ [Open project ⏎]   [Continue in agent view ⌘⏎]     │
│ NEEDS INPUT (1)       │ ┌ New agent in hydra-harness ───────────────────┐  │
│                       │ │ Ask anything… @file  /skill      model ▾  ⏎   │  │
│                       │ └───────────────────────────────────────────────┘  │
└───────────────────────┴────────────────────────────────────────────────────┘
```

- Left: projects, sorted by last activity, with live counts of running / waiting agents.
  Filters "Running" and "Needs input" cut across all projects.
- Right: the agents of the selected project (pi sessions, newest first, branch count, model,
  last message preview), plus a composer to start a new agent right there.
- **Open project (Enter):** opens the full workbench for that folder with the agent panel
  docked on the right.
- **Continue in agent view (Cmd+Enter or click an agent):** opens the agent-only view.

## 5. Agent-only view, and opening the code from it

Agent-only view is **not** a separate app. It is the same workbench window in a layout mode
`hydra.layout = "agent"` where the editor area, side bar and panel are hidden and the agent
transcript fills the window. Switching to the code is a layout change, so it is instant and keeps
the session, scroll position and undo history.

Ways to reach the code from an agent:

- Every file path, diff or symbol in the transcript is a link. Clicking it slides the editor in
  as a split (agent left, editor right) at that location. `Cmd+click` opens it in a full editor.
- Tool cards for `edit`/`write` show an inline diff with **Review in editor**.
- `Cmd+E` toggles agent view ↔ code view. The agent panel stays docked in code view.
- The agent can call `editor_open` (see §7) to show you something ("let me show you where").

Each window holds one project but can hold many agents (tabs in the agent panel), like editor
tabs. Agents of other projects are reachable from Agent Home (`Cmd+Shift+H`).

---

## 6. Editor features

### 6.1 `Cmd+L` — add selection to the agent

1. Takes the current selection (or the current line if none) and creates a **context chip**:
   `{ uri, range, languageId, text, version }`.
2. Adds the chip to the composer of the **focused agent** in this window (the last agent tab
   with focus). If there is none, it opens the agent panel and creates a new agent.
3. Focuses the composer. Pressing `Cmd+L` again with another selection adds another chip.
4. On send, chips become a fenced block with path and line numbers in the user message, so the
   model can refer to `path:line`. Chips stay live: if the file changes before sending, the chip
   follows the range (tracked decorations) and shows "edited".
5. Variants: `Cmd+Shift+L` sends selection to a **new** agent; dragging files or terminal output
   onto the composer adds them the same way. `@file`, `@symbol`, `@diagnostics`, `@git-diff`,
   `@terminal` are available in the composer.

### 6.2 `Cmd+K` — inline edit of the selection only

A small, short-lived pi agent that may change **only the selected range**.

- **Session:** `createAgentSession({ sessionManager: SessionManager.inMemory(), noTools: true,
  customTools: [replaceSelection] })` using the `hydra.inlineEdit.model` (a fast model).
  System prompt from the harness file `prompts/inline-edit.md` (editable).
- **Input:** the instruction typed in the inline widget, the selected text, about 60 lines above
  and below as read-only context, the file path and language, diagnostics in range, and any
  chips added with `@`.
- **Output:** the model calls `replace_selection({ text })`. Nothing else can change the file.
  As a guard, Hydra applies the result only inside the original range (tracked through user edits
  made while it ran).
- **UI:** the widget opens above the selection, streams the new text as an inline diff
  (red/green), then shows **Accept (Cmd+Enter)**, **Reject (Esc)**, **Follow-up** (keeps the
  in-memory session so you can refine), and **Send to agent** (moves the conversation into a
  full agent with the chip attached).
- With no selection, `Cmd+K` generates code at the cursor (empty range).
- In the terminal, `Cmd+K` asks for a shell command and puts it on the prompt without running it.

### 6.3 Autocomplete

Implemented as a built-in `InlineCompletionsProvider` (ghost text, Tab to accept, `Cmd+→` for
word-by-word) that calls the Pi Host **completion path**. This path calls the provider through
pi-ai directly, not through an agent loop, because it must answer in under ~300 ms.

- **Modes per model:** `fim` (prefix/suffix, for Codestral, Qwen-Coder, DeepSeek-Coder, local
  llama.cpp) or `chat` (any chat model, with a prompt that returns only the insertion).
- **Next-edit suggestions:** after an edit, suggest the next likely edit elsewhere in the file
  (rename follow-through, matching changes) shown as a jump hint ("Tab to jump"). Uses the last N
  edits as context. Can be turned off.
- **Context:** prefix/suffix window, recent edits (edit history ring), open tabs ranked by
  recency, symbols imported by the file (via LSP definitions), and the project's `AGENTS.md`
  style notes.
- **Speed:** 75 ms debounce, cancel in-flight requests on keypress, reuse a completion if the
  user types the same characters, prompt caching where the provider supports it, keep a warm
  HTTP/2 connection. Local models (llama.cpp / Ollama) are a first-class option.
- **Privacy:** respects `.hydraignore` / `.gitignore` style excludes; files that match are never
  sent to any model.

---

## 7. How pi and the editor talk: `builtin:hydra-editor`

Hydra's integration is itself a pi extension, loaded by the Pi Host as a **replaceable built-in**
(`builtin:hydra-editor`). This keeps the integration inside pi's own model: users can disable it
(`-builtin:hydra-editor`), replace individual tools with their own extension, or fork it.

**Tools it registers** (each can be turned off in the harness):

| Tool | What it does |
|---|---|
| `editor_open(path, line?, range?)` | Opens/reveals code for the user (switches layout to code view if needed) |
| `editor_selection()` | Current selection and visible range in the active editor |
| `diagnostics(path?)` | LSP problems from the workbench |
| `lsp_definition` / `lsp_references` / `lsp_symbols` | Language-server navigation through the extension host, so any VS Code language extension helps the agent |
| `run_task(name)` | Runs a VS Code task, returns output |
| `terminal_run(cmd)` | Runs in a visible integrated terminal (alternative to pi's `bash`) |

**Events it handles**

- `tool_call` for `edit`/`write`: snapshot the file first (checkpoint) so every agent turn can be
  undone; mark the file in the explorer as "edited by agent".
- `tool_result`: push the diff to the workbench for the review UI (per-hunk accept/reject, or
  "auto-accept" mode). Reject restores the hunk and tells the agent with a steering message.
- `before_agent_start`: add editor state to the context (open files, active selection,
  unsaved buffers) when `hydra.agent.includeEditorState` is on.
- Unsaved buffers: pi's `read` tool is wrapped so it reads the workbench's dirty buffer, not the
  stale file on disk.

**`vscode.hydra` API for VS Code extensions** (proposed API):

```ts
hydra.agents.getActive(): AgentHandle | undefined
hydra.agents.addContext(agentId, chip: ContextChip): void
hydra.agents.onDidChangeStatus: Event<{ agentId, status }>
hydra.tools.register(name, schema, handler)   // contributes a pi tool backed by a VS Code extension
```

So a VS Code extension (a database explorer, a test runner) can give the agent tools without being
rewritten as a pi package.

---

## 8. pi extension UI inside the workbench

The Pi Host passes a `uiContext` to `bindExtensions`. Each call is sent to the window that
shows the agent:

| pi `ctx.ui` | Hydra rendering |
|---|---|
| `select`, `confirm`, `input` | Quick pick / inline card in the transcript |
| `editor` | Temporary editor tab; closing it returns the text |
| `notify` | Workbench notification |
| `setStatus`, `setWidget`, `setTitle` | Agent panel status line, widget slot above the composer, tab title |
| `custom()` (TUI component) | Rendered in an xterm.js view of the pi-tui component. Packages can also ship a `hydra.webview` entry for a richer native UI |
| `addAutocompleteProvider` | Feeds the composer's `@`/`/` completions |
| themes | pi themes map to the transcript colors; VS Code theme wins for the editor |

`/commands` registered by extensions show up in the composer slash menu and in the Command
Palette as `Pi: <command>`. `registerShortcut` bindings are added as workbench keybindings that
apply while the agent panel has focus.

---

## 9. Editing the harness

"Harness" = everything that decides how the agent behaves. Hydra makes every layer editable and
shows which layer a value comes from.

| Layer | Where | Edited with |
|---|---|---|
| System prompt & context files | `AGENTS.md`, `.pi/` context files, `prompts/*.md` | Normal editor, live preview of the final prompt (`session.systemPrompt`) |
| Tools | `defaultTools`, per-agent tool toggles | Harness view (checkbox per tool, including Hydra's) |
| Extensions | `~/.pi/agent/extensions`, `.pi/extensions`, packages | Normal editor; **Reload harness** runs `ctx.reload()` without losing the session |
| Skills, prompt templates, themes | pi resource directories | Normal editor + list in the Harness view |
| Models & thinking | `settings.json`, `models.json`, virtual models | Settings UI |
| Compaction, retry, steering | `settings.json` | Settings UI |
| Hydra's own prompts (Cmd+K, autocomplete) | `~/.hydra/harness/prompts/*.md` | Normal editor |
| pi itself | `hydra.pi.runtime` | Point to a local pi-mono fork |

**Harness view** (activity bar): a tree of the layers above, each opening its file. A
**"Prompt inspector"** shows the exact request of the last turn (system prompt, tools, messages)
using the `context_with_system` / `before_provider_request` events.

**Harness profiles:** a profile is a pi agent directory. New agents pick a profile (default,
"strict reviewer", "local-only"…). Profiles can be exported as a pi package and shared.

**Project trust:** pi's own trust rules apply. Hydra merges them with VS Code Workspace Trust
into one prompt: an untrusted folder loads neither `.pi/extensions` nor VS Code workspace
extensions.

---

## 10. Bring your own key

- **Providers & Keys** settings page lists pi's providers (`ModelRuntime`). Each one offers the
  methods pi supports: API key, OAuth/device sign-in (`/login` flow rendered in a browser window),
  ambient cloud credentials (Bedrock/Vertex), or a custom OpenAI-compatible endpoint
  (`models.json`, `pi.registerProvider`).
- **Key storage:** keys go in the OS keychain (VS Code `SecretStorage`) and are passed to pi at
  startup with `modelRuntime.setRuntimeApiKey(provider, key)`. Since alpha.3 they are also
  written to pi's `auth.json`, so subagent workers and the pi CLI can use them; a provider
  signed in with OAuth there keeps its login. Removing a key removes it from both.
- **Model roles:** separate model settings for *Agent*, *Inline edit (Cmd+K)*,
  *Autocomplete*, and *Compaction*, with a "test" button that measures latency.
- **No telemetry of code or prompts.** VS Code telemetry is off by default in the fork.

---

## 11. Pi packages

- **Pi Packages view** next to the Extensions view: search npm for packages with the
  `pi-package` keyword, plus git URLs and local paths.
- Install / remove / update go through the SDK's `DefaultPackageManager`, so the result is the
  same as `pi install` (`~/.pi/agent/settings.json`, or `.pi/settings.json` with "Install for
  this project").
- Detail page shows what the package contains (extensions, skills, prompts, themes), its
  README and changelog, and a **"runs code with your permissions"** warning with a link to the
  source before install.
- After install, the Pi Host reloads resources for running agents (`ctx.reload()` at the next
  idle point), so no restart is needed.
- Packages can include an optional `hydra` field in `package.json` for workbench contributions
  (webview panels, keybinding defaults). Plain pi packages work without it.

---

## 12. Keybindings (defaults)

| Key | Action |
|---|---|
| `Cmd+L` | Add selection to focused agent |
| `Cmd+Shift+L` | Add selection to a new agent |
| `Cmd+K` | Inline edit selection (terminal: generate command) |
| `Tab` / `Esc` | Accept / dismiss completion |
| `Cmd+I` | Focus agent composer |
| `Cmd+E` | Toggle agent view ↔ code view |
| `Cmd+Shift+H` | Agent Home |
| `Cmd+Enter` / `Cmd+Backspace` | Accept / reject all agent changes in file |
| `Esc` (in composer, while running) | Abort; `Enter` while running = steer, `Alt+Enter` = follow-up |

Conflicts with VS Code defaults (`Cmd+K` chords, `Cmd+L` expand line selection, `Cmd+E` find
selection) are resolved like this: when an editor has a selection, `Cmd+K` opens the inline edit
widget at once; with no selection it waits 300 ms for a second chord key, so VS Code's `Cmd+K …`
chords keep working. `Cmd+L` and `Cmd+E` are rebound; the old actions keep their commands.

---

## 13. Fork strategy

- Base on Code-OSS; keep Hydra code in `src/vs/workbench/contrib/hydra/` and
  `src/vs/platform/hydra/` and touch upstream files as little as possible (layout mode hook,
  startup editor, keybinding defaults, product.json). Rebase on each upstream release; CI runs
  upstream tests plus Hydra tests.
- `product.json`: name, Open VSX gallery, telemetry off, own update server.
- Pi Host is a separate package (`hydra-pi-host`) with its own tests against a fake provider,
  so most agent logic can be developed without building the whole editor.

## 14. Milestones

1. **M0 — Shell:** Code-OSS fork builds and ships; Pi Host process with bundled SDK; one agent
   panel with streaming transcript; BYOK settings.
2. **M1 — Agent-first:** Agent Home, project index from pi sessions, agent-only layout,
   open-code-from-agent, `builtin:hydra-editor` tools, diff review and checkpoints.
3. **M2 — Editor features:** `Cmd+L`, `Cmd+K` inline edit, autocomplete (FIM + chat).
4. **M3 — Harness & packages:** Harness view and profiles, prompt inspector, Pi Packages view,
   extension UI bridge, `vscode.hydra` API.
5. **M4 — Polish:** next-edit suggestions, worktree-per-agent, `hydra.pi.runtime` custom fork,
   RPC/remote Pi Host.

## 15. Open questions

- One Pi Host for all windows, or one per project? (Start with one; shard if a busy extension
  stalls other projects.)
- Should agent-only windows exist without any folder (scratch agents), and where do their
  sessions live?
- How much of pi-tui `custom()` UI to support vs. asking package authors to add a `hydra`
  webview entry.
- Licensing and naming of the fork (MIT Code-OSS is fine; avoid VS Code trademarks).
