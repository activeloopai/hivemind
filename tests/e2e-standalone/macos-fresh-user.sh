#!/bin/sh
# On a macOS runner: make a fresh user whose PATH has no Node, and run one E2E
# mode as that user. Same inputs as linux-container.sh, in $1; mode in $2.
set -eu
in="$1"; mode="$2"
user="hme2e$$"
pass=$(openssl rand -hex 16)
sudo sysadminctl -addUser "$user" -password "$pass" -home "/Users/$user" >/dev/null 2>&1
sudo createhomedir -c -u "$user" >/dev/null 2>&1 || sudo mkdir -p "/Users/$user"
sudo cp -R "$in" "/Users/$user/in"
sudo chown -R "$user" "/Users/$user"
node_dir=""
[ "$mode" = "upgrade" ] && node_dir="${E2E_NODE_DIR:-$(dirname "$(command -v node)")}"
script=run-posix.sh
[ "$mode" = "upgrade" ] && script=run-upgrade-posix.sh
sudo -u "$user" -H env -i HOME="/Users/$user" USER="$user" SHELL=/bin/zsh PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    E2E_TOKEN="$E2E_TOKEN" E2E_ORG="${E2E_ORG:-}" E2E_WORKSPACE="$E2E_WORKSPACE" E2E_NODE_DIR="$node_dir" \
    HIVEMIND_TARGET="${HIVEMIND_TARGET:-}" E2E_RELEASE_DIR="/Users/$user/in/release" E2E_INSTALLER="/Users/$user/in/hivemind.sh" \
    E2E_MARKETPLACE="/Users/$user/in/mp" E2E_OUT="/Users/$user/in/result.json" E2E_PLATFORM="${E2E_PLATFORM:-darwin}-$mode" \
    sh "/Users/$user/in/harness/$script" && rc=0 || rc=$?
sudo cp "/Users/$user/in/result.json" "$in/result-$mode.json" 2>/dev/null || true
sudo chmod a+r "$in/result-$mode.json" 2>/dev/null || true
exit $rc
