#!/usr/bin/env bash
# Separate pi setups for trying Idra with, each in its own folder:
#
#   ~/.idra-sandboxes/<name>/
#     agent/       pi's settings, packages, logins and sessions (PI_CODING_AGENT_DIR)
#     user-data/   Idra's settings and window state (--user-data-dir)
#     ext/         VS Code extensions (--extensions-dir)
#     shared/      state Idra shares across profiles, like Open Recent (--shared-data-dir)
#     worktrees/   agents' git worktrees (HYDRA_WORKTREE_ROOT)
#
# Nothing in a sandbox touches ~/.pi/agent, your Idra settings or another
# sandbox, so setups can be installed side by side and thrown away.
#
#   scripts/sandbox.sh new <name> [--copy-logins]   make one; --copy-logins copies ~/.pi/agent/auth.json in
#   scripts/sandbox.sh pi <name> [args...]          run pi in it, e.g. `pi work install npm:pi-subagents`
#   scripts/sandbox.sh open <name> [folder]         open Idra in it (the built app, else the dev build)
#   scripts/sandbox.sh shell <name>                 a shell with the sandbox's environment
#   scripts/sandbox.sh list                         the sandboxes and the pi packages each has
#   scripts/sandbox.sh rm <name>                    delete one
#
# IDRA_SANDBOXES moves the sandboxes, IDRA_APP picks the app ("Idra Code.app"
# or "dev"), PI picks the pi command.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BOXES="${IDRA_SANDBOXES:-$HOME/.idra-sandboxes}"

die() { echo "sandbox: $*" >&2; exit 1; }
usage() { sed -n '/^#   scripts/s/^#   //p' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

box() {
	[[ -n "${1:-}" ]] || usage 1
	[[ "$1" =~ ^[A-Za-z0-9._-]+$ ]] || die "names are letters, digits, . _ and - only"
	echo "$BOXES/$1"
}

existing() {
	local dir; dir="$(box "$1")"
	[[ -d "$dir/agent" ]] || die "no sandbox '$1' (make it with: $0 new $1)"
	echo "$dir"
}

# The sandbox's environment, for pi and for Idra.
use() {
	export PI_CODING_AGENT_DIR="$1/agent"
	export HYDRA_WORKTREE_ROOT="$1/worktrees"
}

# The pi that ships with Idra, so versions match; PI overrides it.
pi_cmd() {
	if [[ -n "${PI:-}" ]]; then echo "$PI"; return; fi
	local bundled="$ROOT/packages/hydra-pi-host/node_modules/.bin/pi"
	if [[ -x "$bundled" ]]; then echo "$bundled"; return; fi
	command -v pi || die "no pi found; set PI=/path/to/pi"
}

cmd="${1:-}"; shift || true
case "$cmd" in
new)
	dir="$(box "${1:-}")"; shift
	[[ -e "$dir" ]] && die "'$(basename "$dir")' already exists"
	mkdir -p "$dir/agent" "$dir/user-data/User" "$dir/ext" "$dir/worktrees"
	echo '{}' > "$dir/agent/settings.json"
	if [[ "${1:-}" == "--copy-logins" ]]; then
		src="$HOME/.pi/agent/auth.json"
		[[ -f "$src" ]] || die "no $src to copy"
		cp "$src" "$dir/agent/auth.json"
		chmod 600 "$dir/agent/auth.json"
		echo "copied your pi logins in"
	fi
	echo "made $dir"
	echo "next: $0 pi $(basename "$dir") install npm:<package>   then   $0 open $(basename "$dir") [folder]"
	;;
pi)
	dir="$(existing "${1:-}")"; shift
	use "$dir"
	exec "$(pi_cmd)" "$@"
	;;
shell)
	dir="$(existing "${1:-}")"
	use "$dir"
	export IDRA_SANDBOX="$(basename "$dir")"
	echo "in sandbox $IDRA_SANDBOX; exit to leave"
	exec "${SHELL:-/bin/bash}"
	;;
open)
	dir="$(existing "${1:-}")"; shift
	folder="${1:-}"
	[[ -z "$folder" ]] || folder="$(cd "$folder" && pwd)"
	use "$dir"
	args=("--user-data-dir=$dir/user-data" "--extensions-dir=$dir/ext" "--shared-data-dir=$dir/shared" --skip-welcome --skip-release-notes)
	[[ -z "$folder" ]] || args+=("$folder")
	app="${IDRA_APP:-$ROOT/VSCode-darwin-arm64/Idra Code.app}"
	if [[ "$app" != "dev" && -d "$app" ]]; then
		exe="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
		echo "opening $(basename "$app") in sandbox $(basename "$dir")"
		(nohup "$app/Contents/MacOS/$exe" "${args[@]}" > "$dir/app.log" 2>&1 &)
	else
		echo "opening the dev build in sandbox $(basename "$dir")"
		(cd "$ROOT/vscode" && nohup ./scripts/code.sh "${args[@]}" > "$dir/app.log" 2>&1 &)
	fi
	echo "log: $dir/app.log"
	;;
list)
	[[ -d "$BOXES" ]] || { echo "no sandboxes yet"; exit 0; }
	for dir in "$BOXES"/*/; do
		[[ -d "$dir/agent" ]] || continue
		name="$(basename "$dir")"
		packages="$(node -e '
			try {
				const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
				const p = (s.packages ?? []).map(x => typeof x === "string" ? x : x.source).filter(Boolean);
				console.log(p.length ? p.join(", ") : "no packages");
			} catch { console.log("no packages"); }' "$dir/agent/settings.json")"
		logins="$([[ -f "$dir/agent/auth.json" ]] && echo ", has logins" || true)"
		echo "$name: $packages$logins"
	done
	;;
rm)
	dir="$(existing "${1:-}")"
	read -r -p "delete $dir, its pi packages, sessions and logins? [y/N] " ok
	[[ "$ok" == y || "$ok" == Y ]] || exit 1
	rm -rf "$dir"
	echo "deleted"
	;;
""|-h|--help|help) usage ;;
*) usage 1 ;;
esac
