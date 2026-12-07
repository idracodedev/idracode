# Terminal view: pi's TUI on an Idra agent

**Status:** prototype. You open it with **Idra: Open Agent in Terminal** (`idra.openAgentInTerminal`).

## What it is

A workbench terminal tab that runs pi's own interactive TUI (`InteractiveMode`) on the **same** `AgentSession` the agent view shows. pi TUI packages then work as they do in the pi CLI. That covers `ctx.ui.custom`, footers and headers (pi-powerline-footer), editor components, and the tabbed rpiv-ask-user-question. Idra's own features keep working, because the session never leaves the host: review, permissions, spend limits, worktrees and edit snapshots all still apply.

```
workbench terminal ── AgentTerminalPty ──(IPiHostService: terminalInput/Resize, `terminal` events)──┐
                                                                                                    │
pi host:  TerminalView ─ InteractiveMode(HostedRuntime(session), VirtualTerminal) ─ the host's AgentSession ─ agent view events
```

- Host code: `packages/hydra-pi-host/src/terminal.ts` (`VirtualTerminal`, `HostedRuntime`, `raceUIContext`, `TerminalView`), plus the `openTerminal`, `terminalInput`, `terminalResize` and `closeTerminal` methods in `host.ts`.
- Workbench code: `fork/src/vs/workbench/contrib/hydra/browser/agentTerminal.ts`. It is a `BasePty` behind `customPtyImplementation`, so no process is spawned.

## The four questions

1. **Can InteractiveMode drive a host-created session?** Yes.
   - `InteractiveMode` takes an `AgentSessionRuntime`. `HostedRuntime` builds one around the existing session, with services read off the session (cwd, model runtime, settings, resource loader).
   - The host creates sessions exactly as before.
   - We call `init()` and run pi's prompt loop ourselves, not `run()`. `run()` also checks for updates and prints startup notices.
   - A few private methods are overridden on the instance, because they would act on the host process: signal handlers, exit/shutdown, Ctrl+Z (SIGTSTP to the process group), the external editor, fatal-error exit, and the scoped-models notice (`console.log`).
2. **Who owns `ctx.ui` when both views are open?** The TUI does, through a racing context.
   - pi allows rebinding: `bindExtensions` can be called again, and `ctx.ui` is a live getter.
   - While the view is open, extensions get pi's TUI context, wrapped like this:
     - `select`, `confirm` and `input` are asked in **both** views. The first answer wins, and the other prompt is cancelled.
     - `notify`, `setStatus` and string widgets go to both views.
     - Custom components, footer, header, editor components and the editor text are TUI-only.
   - Approvals (Idra's permission cards) also show in the TUI as Allow/Deny, and the first answer wins.
   - On close, the agent view's context is restored by re-applying the bindings, without emitting `session_start` again.
3. **Transport.**
   - `customPtyImplementation` creates the pty. Its bytes travel over the existing host connection as `terminalInput` / `terminalResize` calls and `terminal` events (`output`, `exit`).
   - In the host, `VirtualTerminal` implements pi-tui's `Terminal` interface. It uses pi-tui's `StdinBuffer` to split key sequences and bracketed paste.
4. **Input from either view shows in both.**
   - Both views watch the one session.
   - The TUI already renders the agent view's prompts, because it subscribes to the session.
   - For prompts typed in the TUI, the host emits a new `userMessage` agent event. The agent view renders it as a user message. The host tells the two sources apart by remembering what the agent view sent.

## Trade-offs and what breaks

- **One terminal view at a time.** pi's theme, keybindings and TUI use process globals, so opening a second view closes the first.
- **Session-replacing commands are refused in the TUI.** `/new`, `/resume`, `/fork` and `/import` say to use the agent view, because the host owns which session an agent shows. `/quit` and Ctrl+D only close the view; the agent keeps running.
- **`session_start` runs again when the view opens**, since `bindExtensions` emits it. Extensions that set up state in it will run that setup twice; Idra's own extensions don't use it. Closing the view does not emit it.
- **External editor (Ctrl+G) and Ctrl+Z do nothing.** There is no tty to hand over or suspend.
- **No kitty keyboard protocol.** xterm.js doesn't speak it, so a few modified keys (Shift+Enter and the like) fall back to their legacy encodings.
- **Spend limits:** TUI prompts get the same preflight check as the agent view's. Mid-run enforcement is unchanged.
- **Edit snapshots:** the agent view counts a TUI prompt as a new turn, so restoring works the same way. If the agent view isn't showing that agent, it picks the prompt up from the transcript when it re-attaches.
- **First run may fetch `fd`/`rg`.** pi's `ensureTool` downloads them unless `PI_OFFLINE=1`. The host tests set it.
- **pi internals.** The view relies on private parts of pi 1.7: the `InteractiveMode` methods listed above, `getUserInput`, and `AgentSession._applyExtensionBindings` and its fields. They are typed in one place (`InteractiveModeInternals`, `AgentSessionInternals` in `terminal.ts`) so an upgrade breaks loudly in one place. Upstream, we would ask pi for:
  - a "hosted" option on `InteractiveMode` (no process control);
  - a public `rebindExtensions(uiContext)` that skips `session_start`.

## Not done yet

- The agent view has no button for the command yet; it's in the command palette only.
- The tab is named "pi: agent" rather than the agent's title.
- The terminal view isn't restored after a window reload.
- It hasn't been tried by hand with pi-powerline-footer or rpiv-ask-user-question. The host tests cover the TUI rendering a running agent, prompts from both views, and racing approvals.
