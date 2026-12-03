#!/usr/bin/env bash
# Clone Code-OSS at the pinned tag into ./vscode, apply Hydra on top and
# install its dependencies. Safe to re-run: an existing checkout is kept.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if [ ! -d "$VSCODE_DIR/.git" ]; then
	git clone --depth 1 --branch "$VSCODE_TAG" https://github.com/microsoft/vscode.git "$VSCODE_DIR"
	git -C "$VSCODE_DIR" switch -c hydra
fi

# Refresh the OpenCode model snapshot before each push (see scripts/git-hooks/pre-push).
git -C "$ROOT" config core.hooksPath scripts/git-hooks

(cd "$ROOT/packages/hydra-pi-host" && pnpm install && pnpm build)
bash "$ROOT/scripts/fork/sync.sh"

# Code-OSS pins its own pnpm and wants the Node version in its .nvmrc.
cd "$VSCODE_DIR"
echo "Code-OSS wants Node $(cat .nvmrc); using $(node --version)."
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --no-frozen-lockfile
