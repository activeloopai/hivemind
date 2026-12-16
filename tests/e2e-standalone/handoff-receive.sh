#!/usr/bin/env bash
# Runner side of the E2E token handoff. The public repo stores no Deeplake token:
#   keygen <dir>          make an RSA key pair; the job uploads <dir>/pub.pem
#   wait <dir> <path>     poll the e2e-handoff branch for <path>.enc (the token,
#                         encrypted to this job's own key) and <path>'s installers,
#                         then decrypt into <dir>/token (masked in the log)
# The private key never leaves this runner, and the runner is discarded after
# the job. See handoff-send.sh for the other side.
set -euo pipefail
umask 077
cmd="$1"; dir="$2"
case "$cmd" in
keygen)
    mkdir -p "$dir"
    chmod 700 "$dir"
    openssl genrsa -out "$dir/key.pem" 3072 2>/dev/null
    openssl rsa -in "$dir/key.pem" -pubout -out "$dir/pub.pem" 2>/dev/null
    ;;
wait)
    path="$3"
    cleanup() { rm -f "$dir/key.pem" "$dir/aes.key" "$dir/key.enc" "$dir/key.b64" "$dir/token.enc" "$dir/token.enc.b64"; }
    trap cleanup EXIT
    api="https://api.github.com/repos/$GITHUB_REPOSITORY/contents"
    get() { curl -fsS -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github.raw" "$api/$1?ref=e2e-handoff" -o "$2"; }
    for _ in $(seq 1 180); do
        if get "$path.enc" "$dir/token.enc.b64" 2>/dev/null; then break; fi
        sleep 10
    done
    [ -s "$dir/token.enc.b64" ] || { echo "no token handed off in 30 minutes"; exit 1; }
    # RSA unwraps the random key; the key decrypts the token (too long for RSA alone).
    get "$path.key" "$dir/key.b64"
    openssl base64 -d -A -in "$dir/key.b64" -out "$dir/key.enc"
    openssl pkeyutl -decrypt -inkey "$dir/key.pem" -pkeyopt rsa_padding_mode:oaep -in "$dir/key.enc" -out "$dir/aes.key"
    openssl base64 -d -A -in "$dir/token.enc.b64" -out "$dir/token.enc"
    openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$dir/aes.key" -in "$dir/token.enc" -out "$dir/token"
    echo "::add-mask::$(cat "$dir/token")"
    get "$(dirname "$path")/hivemind.sh" "$dir/hivemind.sh"
    get "$(dirname "$path")/hivemind.ps1" "$dir/hivemind.ps1"
    ;;
esac
