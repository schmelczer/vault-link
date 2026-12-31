#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
source scripts/release/common.sh

release="$PWD/release"
web_dist="$PWD/frontend/web-app/dist"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cleanup() {
    local result=$? pid

    for pid in "$cli_pid" "$server_pid"; do
        [[ -n $pid ]] || continue
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
    done

    if (( result != 0 )) && [[ -f server.log ]]; then
        cat server.log >&2
    fi
}

check_downloads() (
    cd "$release"
    verify_release "$release"

    unzip -q vault-link.zip -d "$work/plugin"
    for file in main.js manifest.json styles.css; do
        cmp "$file" "$work/plugin/$file"
    done

    unzip -q vaultlink-web.zip -d "$work/web"
    diff -qr "$web_dist" "$work/web"

    npm install --global --prefix "$work" --offline --no-audit --no-fund ./vault-link-cli.tgz
    test "$("$work/bin/vaultlink" --version)" = "$(jq -r .version manifest.json)"
)

check_cli() {
    local url=$1 attempt

    echo "Testing the npm-installed CLI"
    mkdir vault
    echo "Pi release smoke test" > vault/pi-release.md

    "$work/bin/vaultlink" --local-path vault --remote-uri "$url" --vault-name pi --token pi-check &
    cli_pid=$!

    for ((attempt = 0; attempt < 60; attempt++)); do
        kill -0 "$cli_pid"

        if curl -fsS --max-time 5 -H 'Authorization: Bearer pi-check' "$url/vaults/pi/vault-snapshot" \
            | jq -e 'any(.documents[]; .path == "pi-release.md")' >/dev/null; then
            return 0
        fi

        sleep 1
    done

    echo "Packaged CLI did not upload pi-release.md" >&2
    return 1
}

check_server() (
    target=$1
    shift

    echo "Testing $target"
    mkdir "$work/$target"
    cd "$work/$target"

    cli_pid=
    server_pid=
    trap cleanup EXIT

    printf 'server: {host: 127.0.0.1, port: 0}\nusers: [{name: test, token: pi-check}]\n' > config.yml

    # The first poll can run before the background process opens its log.
    touch server.log
    RUST_LOG=sync_server::server=info "$@" "$release/$target" \
        config.yml --color never >server.log 2>&1 &
    server_pid=$!

    for ((attempt = 0; attempt < 30; attempt++)); do
        kill -0 "$server_pid"
        url=$(sed -n 's|.*Listening on \(http://127\.0\.0\.1:[0-9]*\).*|\1|p' server.log)
        [[ -z $url ]] || break
        sleep 1
    done

    : "${url:?Server did not announce a listening port}"

    curl -fsS --max-time 10 -H 'Authorization: Bearer pi-check' "$url/vaults/pi/vault-snapshot" \
        | jq -e '.headEventId == 0'

    curl -fsS --max-time 10 "$url/" | cmp - "$web_dist/index.html"
    curl -fsS --max-time 10 "$url/sw.js" | cmp - "$web_dist/sw.js"

    check_cli "$url"
)

check_downloads

while read -r _ name arch _; do
    case "$arch" in
        arm/v7) check_server "$name" qemu-arm -cpu cortex-a7 -L /usr/arm-linux-gnueabihf ;;
        arm64) check_server "$name" qemu-aarch64 -cpu cortex-a53 -L /usr/aarch64-linux-gnu ;;
    esac
done < <(server_targets)
