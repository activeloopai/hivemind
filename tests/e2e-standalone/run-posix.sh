#!/bin/sh
# One E2E run on a fresh macOS or Linux machine (or a fresh user, or a container)
# with no Node: the one-line installer, Claude Code, capture, recall, uninstall.
#
#   E2E_RELEASE_DIR  release assets (hivemind-<target>.tar.gz + .sha256, native packs)
#   E2E_INSTALLER    hivemind.sh to test
#   E2E_MARKETPLACE  a Claude Code marketplace dir holding the plugin build to test
#   E2E_TOKEN E2E_ORG E2E_WORKSPACE   the Deeplake test workspace
#   E2E_OUT          where e2e.mjs writes its JSON result
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export PATH="$HOME/.local/bin:$PATH"

# The installer reads $BASE/latest/download/<asset>; serve the local assets that way.
base=$(mktemp -d)
mkdir -p "$base/latest"
ln -s "$E2E_RELEASE_DIR" "$base/latest/download"

if ! command -v claude >/dev/null 2>&1; then
    t0=$(date +%s)
    curl -fsSL https://claude.ai/install.sh | bash >/dev/null 2>&1
    echo "claude code installed in $(( $(date +%s) - t0 ))s: $(claude --version)"
fi
claude plugin marketplace add "$E2E_MARKETPLACE" >/dev/null

t0=$(date +%s)
HIVEMIND_DOWNLOAD_BASE="file://$base" HIVEMIND_TOKEN="$E2E_TOKEN" HIVEMIND_WORKSPACE_ID="$E2E_WORKSPACE" \
    HIVEMIND_NO_TELEMETRY=1 sh "$E2E_INSTALLER" </dev/null
echo "INSTALL_SECONDS=$(( $(date +%s) - t0 ))"

E2E_CLAUDE=$(command -v claude) E2E_UNINSTALL="${E2E_UNINSTALL:-1}" \
    "$HOME/.hivemind/bin/hivemind" "$here/e2e.mjs"
