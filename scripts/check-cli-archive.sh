#!/usr/bin/env bash
# Run the shipped Node and CLI together against the Raspberry Pi smoke-test server.
set -euo pipefail

archive=${1:?Usage: check-cli-archive.sh ARCHIVE [EMULATOR ARGS...]}
shift
work=$(mktemp -d)
pid=
cleanup() {
    if [[ -n $pid ]]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
    fi
    rm -rf "$work"
}
trap cleanup EXIT

tar -xzf "$archive" -C "$work"
cd "$work"
"$@" ./node cli.js --version
mkdir vault
echo "Pi release smoke test" > vault/pi-release.md
url=${VAULTLINK_REMOTE_URI:-http://127.0.0.1:3000}
"$@" ./node cli.js --local-path vault --remote-uri "$url" --vault-name pi --token pi-check &
pid=$!

for ((attempt = 0; attempt < 60; attempt++)); do
    kill -0 "$pid"
    if curl --fail --silent --show-error --max-time 5 -H 'Authorization: Bearer pi-check' \
        "$url/vaults/pi/vault-snapshot" | jq -e 'any(.documents[]; .path == "pi-release.md")' >/dev/null; then
        exit 0
    fi
    sleep 1
done
echo "Packaged CLI did not upload pi-release.md" >&2
exit 1
