#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
web_dist="$root/frontend/web-app/dist"
archive=${1:?Usage: check-pi-release.sh CLI_ARCHIVE}
archive=$(cd "$(dirname "$archive")" && pwd)/$(basename "$archive")

check_server() (
    target=$1
    shift
    work=$(mktemp -d)
    cd "$work"
    printf 'server: {host: 127.0.0.1, port: 0}\nusers: [{name: test, token: pi-check}]\n' > config.yml
    RUST_LOG=sync_server::server=info "$@" "$root/sync-server/artifacts/sync-server-linux-$target" \
        config.yml --color never >server.log 2>&1 &
    pid=$!
    cleanup() {
        result=$?
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
        if (( result != 0 )); then cat server.log >&2; fi
        rm -rf "$work"
    }
    trap cleanup EXIT

    for ((attempt = 0; attempt < 30; attempt++)); do
        kill -0 "$pid"
        url=$(sed -n 's|.*Listening on \(http://127\.0\.0\.1:[0-9]*\).*|\1|p' server.log)
        [[ -z $url ]] || break
        sleep 1
    done
    : "${url:?Server did not announce a listening port}"
    curl -fsS --max-time 10 -H 'Authorization: Bearer pi-check' "$url/vaults/pi/vault-snapshot" \
        | jq -e '.headEventId == 0'
    curl -fsS --max-time 10 "$url/" | cmp - "$web_dist/index.html"
    curl -fsS --max-time 10 "$url/sw.js" | cmp - "$web_dist/sw.js"
    if [[ $target == aarch64 ]]; then
        VAULTLINK_REMOTE_URI="$url" "$root/scripts/check-cli-archive.sh" "$archive" "$@"
    fi
)

check_server armv7 qemu-arm -cpu cortex-a7 -L /usr/arm-linux-gnueabihf
check_server aarch64 qemu-aarch64 -cpu cortex-a53 -L /usr/aarch64-linux-gnu
