#!/usr/bin/env bash
# Capture edits made to upstream files in ./vscode back into fork/patches.
# Overlay files (anything Hydra owns) are not patches: edit them under fork/.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
cd "$VSCODE_DIR"
mkdir -p "$PATCH_DIR"

save() { # save <name> <paths...>
	local name="$1"; shift
	git diff --quiet -- "$@" && return
	git diff -- "$@" > "$PATCH_DIR/$name.patch"
	echo "saved $name.patch"
}

save 0001-product          product.json
save 0002-pi-host-dependency package.json
save 0003-workbench-entry  src/vs/workbench/workbench.desktop.main.ts build/next/index.ts
save 0004-default-theme    src/vs/workbench/services/themes/common/workbenchThemeService.ts extensions/theme-defaults/package.json extensions/theme-defaults/package.nls.json
save 0008-workspace-watcher-leak src/vs/workbench/contrib/files/browser/workspaceWatcher.ts
save 0009-package-pi-host   build/gulpfile.vscode.ts
