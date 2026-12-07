# Idra Code

An agent-first code editor: a Code-OSS fork with the [Pi](https://github.com/badlogic/pi-mono) coding agent built in. Reopen your Pi sessions, review the agent's edits hunk by hunk, give an agent its own Git worktree, and keep using your Pi packages and provider logins.

**[idra.sh](https://idra.sh/)** · **[Download](https://github.com/idracodedev/idracode/releases)** · **[User guide](docs/guide/README.md)** · **[Report an issue](https://github.com/idracodedev/idracode/issues)**

**Status: developer preview.** There is an Apple silicon build for macOS on the [releases page](https://github.com/idracodedev/idracode/releases). It isn't notarized yet; see [Install Idra](docs/guide/install.md). Idra was called Hydra Code during early development, so the code and some internal names still say Hydra.

## Using Idra

- [Install Idra](docs/guide/install.md)
- [Your first agent](docs/guide/getting-started.md)
- [Reviewing changes and checkpoints](docs/guide/reviewing-changes.md)
- [Agent worktrees](docs/guide/worktrees.md)
- [Permissions, subagents and spending](docs/guide/permissions-and-spending.md)
- [Editor features](docs/guide/editor-features.md)
- [Troubleshooting and known limits](docs/guide/troubleshooting.md)

The rest of this README is about building and working on Idra. The design is in [docs/DESIGN.md](docs/DESIGN.md), and releases are described in [docs/RELEASING.md](docs/RELEASING.md).

## Layout

| Path | What it is |
| --- | --- |
| `packages/hydra-pi-host` | The Pi Host: the pi SDK behind a small JSON protocol. It runs as an Electron utility process inside the editor, or on its own with `--stdio`. It has its own tests against pi's faux provider. |
| `fork/src`, `fork/extensions` | The overlay: files Hydra owns, copied into the Code-OSS tree as they are. |
| `fork/patches` | The few edits Hydra makes to upstream files: `product.json`, the workbench entry point, the default theme. |
| `scripts/fork` | Scripts that clone, sync and capture patches. |
| `vscode/` | The Code-OSS checkout (gitignored). It is built from the tag pinned in `scripts/fork/common.sh`. |

## Getting started

You need Node 24 (whatever `vscode/.nvmrc` says), `corepack`, and the Xcode command line tools on macOS.

```bash
pnpm fork:bootstrap
```

This clones Code-OSS, builds the Pi Host, applies the overlay and patches, and installs dependencies. Then build and run it:

```bash
cd vscode && node build/next/index.ts transpile && node build/lib/electron.ts && ./scripts/code.sh
```

In the editor, run **Idra: Open Settings** (or the gear in the agent panel) to sign in with a subscription (Claude Pro/Max, ChatGPT Plus/Pro, GitHub Copilot) or add an API key, pick a default model and install pi packages, then **Idra: Focus Agent**. Keys you add in Idra go to the OS keychain through VS Code's secret storage, and are also saved to pi's `~/.pi/agent/auth.json` so subagent workers and `pi` in a terminal can use them. Logins you made with the pi CLI and provider environment variables work too.

`pnpm fork:smoke` launches the built app with Playwright against a throwaway pi folder, with provider keys stripped from the environment, and writes screenshots to `.smoke/`.

Set `HYDRA_PI_FAUX=1` to give the Pi Host a fake provider, "Faux (test)" (`hydra-faux/faux-1`). It needs no key and makes no network calls. Each turn it reads the first file your prompt mentions with pi's `read` tool, then answers about it. The smoke test uses it to run a real agent turn. Without the variable it is never registered.

## Working on the fork

- **Hydra's own code:** edit it under `fork/`, then run `pnpm fork:sync`.
- **Upstream files:** edit them in `vscode/`, then run `pnpm fork:save-patches`.
- **The Pi Host protocol** lives only in `packages/hydra-pi-host/src/protocol.ts`. `sync` copies it to `vscode/src/vs/platform/hydra/common/piProtocol.ts`.
- **Theme colours** come from the design tokens in `scripts/fork/gen-themes.mjs`. Run `pnpm fork:themes` after changing them.

## Known gaps

- The first agent in a session can take a few seconds to start. pi installs the user's pi packages (from `~/.pi/agent/settings.json`) the first time.
- In `--stdio` mode, output from those npm installs is mixed into stdout. Clients should skip lines that are not JSON.
- The agent start screen and `Cmd+L` are planned; see the design doc, §14. User-facing limits are in [Troubleshooting](docs/guide/troubleshooting.md#known-limits).
