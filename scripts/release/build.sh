#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
root=$PWD

build_servers() (
    cd sync-server

    if (( $# == 0 )); then
        set -- x86_64-unknown-linux-gnu x86_64-unknown-linux-musl aarch64-unknown-linux-gnu \
            armv7-unknown-linux-gnueabihf x86_64-pc-windows-gnu
    fi

    export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
    export CARGO_TARGET_ARMV7_UNKNOWN_LINUX_GNUEABIHF_LINKER=arm-linux-gnueabihf-gcc
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc

    for target in "$@"; do
        case "$target" in
            x86_64-unknown-linux-gnu) name=linux-x86_64 ;;
            x86_64-unknown-linux-musl) name=linux-x86_64-musl ;;
            aarch64-unknown-linux-gnu) name=linux-aarch64 ;;
            armv7-unknown-linux-gnueabihf) name=linux-armv7 ;;
            x86_64-pc-windows-gnu) name=windows-x86_64 ;;
            *) name=${target//-/_} ;;
        esac

        ext=""
        if [[ $target == *windows* ]]; then ext=.exe; fi

        rustup target add "$target"
        cargo build --locked --release --target "$target"
        cp "${CARGO_TARGET_DIR:-target}/$target/release/sync_server$ext" "$assets/sync-server-$name$ext"
    done
)

package_arm64_cli() (
    cd "$work"

    node_version=v26.15.1
    node_dist="node-$node_version-linux-arm64"
    # From https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
    sha256=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420

    curl --fail --silent --show-error --location --retry 3 \
        "https://nodejs.org/dist/$node_version/$node_dist.tar.xz" -o node.tar.xz
    printf '%s  node.tar.xz\n' "$sha256" | sha256sum -c -
    tar -xJf node.tar.xz "$node_dist/bin/node" "$node_dist/LICENSE"

    mv "$node_dist/bin/node" node
    mv "$node_dist/LICENSE" NODE-LICENSE
    cp "$root/frontend/local-client-cli/dist/cli.js" .

    tar --format=ustar -czf "$assets/local-client-cli-linux-aarch64.tar.gz" node cli.js NODE-LICENSE
)

scripts/utils/check-node.sh

# The release server embeds the web app built alongside the plugin and CLI.
npm --prefix frontend run build

mkdir -p release
work=$(mktemp -d "$root/release/.build.XXXXXX")
trap 'rm -rf "$work"' EXIT

assets="$work/assets"
mkdir "$assets"

cp frontend/obsidian-plugin/dist/{main.js,manifest.json,styles.css} "$assets/"
(cd "$assets" && zip -q vault-link.zip main.js manifest.json styles.css)
(cd frontend/web-app/dist && zip -qr "$assets/vaultlink-web.zip" .)

# Pack the exact bundle already built for the ARM64 archive.
npm --prefix frontend pack -w local-client-cli --ignore-scripts --pack-destination "$work"
mv "$work"/vault-link-cli-*.tgz "$assets/vault-link-cli.tgz"

build_servers "$@"
package_arm64_cli

(cd "$assets" && sha256sum * > SHA256SUMS)

# Drop old targets only after all the new assets are ready.
rm -f release/sync-server-*
mv "$assets"/* release/
