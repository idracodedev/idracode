#!/usr/bin/env bash
# Build the exact tagged checkout on Apple silicon and stage a preview ZIP.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  printf '%s\n' 'Run this build on an Apple silicon Mac.' >&2
  exit 1
fi

if [[ $# != 1 ]]; then
  printf 'Usage: bash %s <release-tag>\n' "$0" >&2
  exit 1
fi

tag="$1"

if [[ ! "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  printf '%s\n' 'Use a release tag such as v0.1.0-alpha.1.' >&2
  exit 1
fi

if ! tagged_commit="$(git rev-parse --verify "refs/tags/$tag^{commit}")" || [[ "$(git rev-parse HEAD)" != "$tagged_commit" ]]; then
  printf 'Check out the local release tag %s before building.\n' "$tag" >&2
  exit 1
fi

if [[ -n "$(git status --porcelain --untracked-files=normal)" || -e vscode || -e VSCode-darwin-arm64 ]]; then
  printf '%s\n' 'Use a fresh, clean release checkout without an existing Code-OSS tree or app bundle.' >&2
  exit 1
fi

if [[ -e "dist/releases/$tag" ]]; then
  printf 'Release artifacts already exist at dist/releases/%s.\n' "$tag" >&2
  exit 1
fi

if [[ ! -f LICENSE ]]; then
  printf '%s\n' 'The tagged source needs the Idra license.' >&2
  exit 1
fi

pnpm fork:bootstrap
required_node="$(tr -d '[:space:]' < vscode/.nvmrc)"
if [[ "$(node -p 'process.versions.node')" != "$required_node" ]]; then
  printf 'Switch to Node %s before creating a fresh release checkout.\n' "$required_node" >&2
  exit 1
fi
pnpm --filter hydra-pi-host test
(cd vscode && npm run gulp -- vscode-darwin-arm64)
python3 website/scripts/package-macos-preview.py
python3 scripts/release/stage-macos.py "$tag"
