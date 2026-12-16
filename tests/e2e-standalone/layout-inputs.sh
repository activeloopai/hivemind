#!/usr/bin/env bash
# Lay out one E2E job's inputs under <runner-temp>/in, from the downloaded
# artifacts and the handoff: release/, mp/ (plugin marketplace), the
# installers, harness/. Kept out of the workflow so it can change without a
# workflow edit.
#   layout-inputs.sh <runner-temp>
set -euo pipefail
shopt -s nullglob
harness=$(cd "$(dirname "$0")" && pwd)
cd "$1"
mkdir -p in/release in/mp
archives=(release/hivemind-*.tar.gz* release/hivemind-*.zip*)
[ "${#archives[@]}" -gt 0 ] || { echo "no standalone release archives found in $1/release"; exit 1; }
cp "${archives[@]}" in/release/
rm -f in/release/e2e-marketplace.tar.gz
# Relative paths: Git Bash's GNU tar reads "D:\..." as host "D".
(cd in/mp && tar -xzf ../../mp-artifact/e2e-marketplace.tar.gz)
cp handoff/hivemind.sh handoff/hivemind.ps1 in/
cp -r "$harness" in/harness
ls -R in/release
