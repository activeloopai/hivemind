#!/usr/bin/env bash
# Operator side of the E2E token handoff (see handoff-receive.sh). Run it on a
# machine that holds the test token, after dispatching the standalone workflow
# with e2e=true:
#
#   E2E_TOKEN=... handoff-send.sh <run-id> <installer-dir>
#
# It waits for each E2E job's public key, encrypts the token to it, and pushes
# the ciphertexts plus the installers to test to the e2e-handoff branch.
# Delete that branch when the run is done: git push origin --delete e2e-handoff
set -euo pipefail
run="$1"; installers="$2"
repo="${GITHUB_REPOSITORY:-activeloopai/hivemind}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
want=0
for _ in $(seq 1 120); do
    want=$(gh api "repos/$repo/actions/runs/$run/jobs?per_page=100" -q '[.jobs[] | select(.name | startswith("e2e"))] | length')
    [ "$want" -gt 0 ] && break
    sleep 15
done
[ "$want" -gt 0 ] || { echo "no e2e jobs appeared for run $run"; exit 1; }
echo "waiting for $want public keys"
for _ in $(seq 1 120); do
    gh api "repos/$repo/actions/runs/$run/artifacts?per_page=100" -q '.artifacts[] | select(.name | startswith("e2e-pubkey-")) | "\(.id) \(.name)"' > "$work/list"
    [ "$(wc -l < "$work/list")" -ge "$want" ] && break
    sleep 15
done
[ "$(wc -l < "$work/list")" -ge "$want" ] || { echo "timed out waiting for $want public keys"; exit 1; }
git clone -q --depth 1 "https://github.com/$repo.git" "$work/repo"
cd "$work/repo"
git checkout -q --orphan e2e-handoff
git rm -rqf . >/dev/null
mkdir -p "$run"
cp "$installers/hivemind.sh" "$installers/hivemind.ps1" "$run/"
while read -r id name; do
    target="${name#e2e-pubkey-}"
    gh api "repos/$repo/actions/artifacts/$id/zip" > "$work/$id.zip"
    unzip -qo "$work/$id.zip" -d "$work/$id"
    # The token is longer than RSA-OAEP can hold: RSA wraps a random key, the key encrypts the token.
    openssl rand -hex 32 > "$work/$id/key"
    openssl pkeyutl -encrypt -pubin -inkey "$work/$id/pub.pem" -pkeyopt rsa_padding_mode:oaep -in "$work/$id/key" | openssl base64 -A > "$run/$target.key"
    printf '%s' "$E2E_TOKEN" | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$work/$id/key" | openssl base64 -A > "$run/$target.enc"
    echo "encrypted for $target"
done < "$work/list"
git add -A
git -c user.name="github-actions[bot]" -c user.email="github-actions[bot]@users.noreply.github.com" commit -qm "test: e2e handoff for run $run"
git push -qf origin e2e-handoff
echo "pushed; delete when done: git push origin --delete e2e-handoff"
