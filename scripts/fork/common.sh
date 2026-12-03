# Shared settings for the fork scripts. Sourced, not run.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VSCODE_DIR="$ROOT/vscode"
VSCODE_TAG="1.148.0"
FORK_DIR="$ROOT/fork"
PATCH_DIR="$FORK_DIR/patches"
PROTOCOL_SRC="$ROOT/packages/hydra-pi-host/src/protocol.ts"
PROTOCOL_DST="$VSCODE_DIR/src/vs/platform/hydra/common/piProtocol.ts"
