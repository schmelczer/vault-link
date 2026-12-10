#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../sync-server"
(cd ../frontend && npm run build -w vaultlink-web)

if (( $# == 0 )); then
    set -- x86_64-unknown-linux-gnu x86_64-unknown-linux-musl aarch64-unknown-linux-gnu \
        armv7-unknown-linux-gnueabihf x86_64-pc-windows-gnu
fi

export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
export CARGO_TARGET_ARMV7_UNKNOWN_LINUX_GNUEABIHF_LINKER=arm-linux-gnueabihf-gcc
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc

mkdir -p artifacts
rm -f artifacts/sync-server-*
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
    cp "${CARGO_TARGET_DIR:-target}/$target/release/sync_server$ext" "artifacts/sync-server-$name$ext"
done
