#!/usr/bin/env bash
# Build one platform's release assets: the standalone executable and its
# native packs, under dist-bin/. Runs on the platform it builds for, with the
# Node the executable will embed already on PATH.
#
#   bash scripts/sea/ci-build.sh <target>     e.g. linux-x64, darwin-arm64, windows-x64, linux-arm64-musl
set -euo pipefail
target="$1"
node --version
npm ci --ignore-scripts --no-audit --no-fund
node scripts/ensure-tree-sitter.mjs
npm run build
node scripts/sea/build-packs.mjs --target "$target"
node scripts/sea/build.mjs --target "$target" --packs dist-bin
ls -l dist-bin
