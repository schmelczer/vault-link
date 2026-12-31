#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
source scripts/release/common.sh

root=$PWD

build_servers() (
    cd sync-server

    export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
    export CARGO_TARGET_ARMV7_UNKNOWN_LINUX_GNUEABIHF_LINKER=arm-linux-gnueabihf-gcc
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc

    for target in "$@"; do
        ext=""
        if [[ $target == *windows* ]]; then ext=.exe; fi

        rustup target add "$target"
        cargo build --locked --release --target "$target"
        cp "${CARGO_TARGET_DIR:-target}/$target/release/sync_server$ext" "$assets/$(server_filename "$target")"
    done
)

scripts/utils/check-node.sh

# The release server embeds the web app.
npm --prefix frontend run build -w obsidian-plugin -w web-app

mkdir -p release
work=$(mktemp -d "$root/release/.build.XXXXXX")
trap 'rm -rf "$work"' EXIT

assets="$work/assets"
mkdir "$assets"

cp frontend/obsidian-plugin/dist/{main.js,manifest.json,styles.css} "$assets/"
(cd "$assets" && zip -q vault-link.zip main.js manifest.json styles.css)
(cd frontend/web-app/dist && zip -qr "$assets/vaultlink-web.zip" .)

npm --prefix frontend pack -w local-client-cli --pack-destination "$work"
mv "$work"/vault-link-cli-*.tgz "$assets/vault-link-cli.tgz"

if (( $# == 0 )); then
    set -- "${release_targets[@]}"
fi

build_servers "$@"

release_checksums "$assets" "$@" > "$assets/SHA256SUMS"

# Only replace previous outputs. Leave unknown files untouched for inspection.
shopt -s dotglob nullglob

for file in "$root"/release/*; do
    [[ $file == "$work" ]] && continue

    if [[ ! -f $file || -L $file || ! -f $assets/${file##*/} ]]; then
        echo "Unexpected file in the release directory: $file" >&2
        exit 1
    fi
done

mv "$assets"/* release/
