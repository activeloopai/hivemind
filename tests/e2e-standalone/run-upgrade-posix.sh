#!/bin/sh
# Upgrade E2E: a machine with an npm install of the released hivemind (hooks on a
# bare `node`) runs the new one-line installer, then loses node from PATH (an nvm
# switch, a desktop app without nvm). Capture must keep working, once per event.
#
#   E2E_NODE_DIR     bin dir of a Node 22 for the old install (taken off PATH later)
#   plus everything run-posix.sh reads
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$HOME/.codex" "$HOME/.cursor"

if ! command -v claude >/dev/null 2>&1; then
    curl -fsSL https://claude.ai/install.sh | bash >/dev/null 2>&1
fi

# 1. The old install: npm, released version, hooks on `node`.
PATH="$E2E_NODE_DIR:$PATH" npm config set prefix "$HOME/.npm-global" >/dev/null
PATH="$E2E_NODE_DIR:$PATH" npm install -g --no-fund --no-audit @deeplake/hivemind >/dev/null 2>&1
old=$(PATH="$HOME/.npm-global/bin:$E2E_NODE_DIR:$PATH" hivemind --version)
PATH="$HOME/.npm-global/bin:$E2E_NODE_DIR:$PATH" HIVEMIND_TOKEN="$E2E_TOKEN" hivemind install --skip-auth >/dev/null 2>&1 || true
grep -q '"node \\"' "$HOME/.codex/hooks.json" || { echo "fixture: the old install did not write node hooks"; exit 1; }
echo "OLD_INSTALL=npm $old (codex hooks on bare node)"

# 2. The new release is what the marketplace serves (stand-in: the local build).
claude plugin marketplace remove hivemind >/dev/null 2>&1 || true
claude plugin marketplace add "$E2E_MARKETPLACE" >/dev/null

# 3. The one-line installer, run where node and npm are still on PATH.
base=$(mktemp -d)
mkdir -p "$base/latest"
ln -s "$E2E_RELEASE_DIR" "$base/latest/download"
PATH="$HOME/.npm-global/bin:$E2E_NODE_DIR:$PATH" HIVEMIND_DOWNLOAD_BASE="file://$base" HIVEMIND_TOKEN="$E2E_TOKEN" \
    HIVEMIND_WORKSPACE_ID="$E2E_WORKSPACE" HIVEMIND_NO_TELEMETRY=1 sh "$E2E_INSTALLER" </dev/null
[ ! -e "$HOME/.npm-global/lib/node_modules/@deeplake/hivemind" ] || { echo "FAIL the npm install is still there"; exit 1; }
echo "PASS npm-removed"

# 4. Node is gone from PATH; everything must still work through the executable.
E2E_CLAUDE=$(command -v claude) E2E_UNINSTALL="${E2E_UNINSTALL:-1}" \
    "$HOME/.hivemind/bin/hivemind" "$here/e2e.mjs"
