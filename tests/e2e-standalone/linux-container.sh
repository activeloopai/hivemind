#!/bin/sh
# Inside a fresh Linux container (ubuntu or alpine, as root): make a user with
# no Node and run one E2E mode as that user. /e2e holds the inputs:
#   release/ (assets), mp/ (plugin marketplace), hivemind.sh, harness/ (this dir)
#   $1 = fresh | upgrade
set -eu
mode="$1"
if command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl ca-certificates git bash libgcc libstdc++ ripgrep xz >/dev/null
    adduser -D e2e
    export USE_BUILTIN_RIPGREP=0
else
    apt-get update -qq >/dev/null 2>&1
    apt-get install -y -qq curl ca-certificates git xz-utils >/dev/null 2>&1
    useradd -m e2e
fi
if command -v node >/dev/null 2>&1; then echo "fixture broken: node present"; exit 1; fi
node_dir=""
if [ "$mode" = "upgrade" ]; then
    arch=$(uname -m); case "$arch" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; esac
    curl -fsSL "https://nodejs.org/dist/v22.20.0/node-v22.20.0-linux-$arch.tar.xz" | tar -xJ -C /opt
    node_dir="/opt/node-v22.20.0-linux-$arch/bin"
fi
cp -r /e2e /home/e2e/in
chown -R e2e /home/e2e/in
script=run-posix.sh
[ "$mode" = "upgrade" ] && script=run-upgrade-posix.sh
export E2E_TOKEN E2E_ORG="${E2E_ORG:-}" E2E_WORKSPACE E2E_NODE_DIR="$node_dir" \
    E2E_RELEASE_DIR=/home/e2e/in/release E2E_INSTALLER=/home/e2e/in/hivemind.sh \
    E2E_MARKETPLACE=/home/e2e/in/mp E2E_OUT=/home/e2e/in/result.json \
    E2E_PLATFORM="${E2E_PLATFORM:-linux}-$mode" USE_BUILTIN_RIPGREP="${USE_BUILTIN_RIPGREP:-}"
su -p e2e -c "cd /home/e2e && HOME=/home/e2e sh /home/e2e/in/harness/$script" && rc=0 || rc=$?
cp /home/e2e/in/result.json "/e2e/result-$mode.json" 2>/dev/null || true
exit $rc
