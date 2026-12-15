#!/usr/bin/env bash
# Rebuild the proofs, audit them, and run the conformance check.
# Usage: bash proofs/check.sh [conformance cases]   (from the repo root)
set -euo pipefail
cd "$(dirname "$0")/lean"

if grep -nE '\bsorry\b|\badmit\b|^\s*axiom\b|native_decide|implemented_by|@\[extern' Hivemind/*.lean Hivemind.lean; then
  echo "proofs: a proof hole or an unchecked shortcut is in the Lean files" >&2
  exit 1
fi

lake build 2>&1 | grep -E '^(error|✖)' -A20 && { echo "proofs: lake build failed" >&2; exit 1; }
lake build >/dev/null

out=$(lake env lean Audit.lean 2>&1)
echo "$out" | grep -q "depends on axioms" || { echo "$out"; echo "proofs: no axiom report" >&2; exit 1; }
bad=$(echo "$out" | grep -oE "\[[^]]*\]" | tr -d '[] ' | tr ',' '\n' | grep -vxE 'propext|Classical.choice|Quot.sound' | sort -u || true)
if [ -n "$bad" ] || echo "$out" | grep -q "error"; then
  echo "$out"; echo "proofs: unexpected axioms: $bad" >&2; exit 1
fi
n=$(grep -c "^#print axioms" Audit.lean)
[ "$(echo "$out" | grep -c "depends on axioms\|does not depend on any axioms")" = "$n" ] || { echo "$out"; echo "proofs: missing axiom report" >&2; exit 1; }
echo "proofs: $n theorems checked, axioms within propext, Classical.choice, Quot.sound"

cd ../..
npx tsx proofs/conformance/run.ts --cases "${1:-3000}"
