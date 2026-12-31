#!/usr/bin/env bash

# Rust triple, download, Docker architecture, images, linker, Debian cross packages.
server_targets() {
    cat <<'TARGETS'
x86_64-unknown-linux-gnu sync-server-linux-x86_64 amd64 both x86_64-linux-gnu-gcc gcc-x86-64-linux-gnu libc6-dev-amd64-cross
x86_64-unknown-linux-musl sync-server-linux-x86_64-musl - - musl-gcc musl-tools
aarch64-unknown-linux-gnu sync-server-linux-aarch64 arm64 both aarch64-linux-gnu-gcc gcc-aarch64-linux-gnu libc6-dev-arm64-cross
armv7-unknown-linux-gnueabihf sync-server-linux-armv7 arm/v7 server arm-linux-gnueabihf-gcc gcc-arm-linux-gnueabihf libc6-dev-armhf-cross
x86_64-pc-windows-gnu sync-server-windows-x86_64.exe - - x86_64-w64-mingw32-gcc gcc-mingw-w64-x86-64
TARGETS
}

server_filename() {
    local triple name

    while read -r triple name _; do
        if [[ $triple == "$1" ]]; then
            echo "$name"
            return
        fi
    done < <(server_targets)

    # A local build can also request an unlisted native Rust target.
    case "$1" in
        *windows*) echo "sync-server-${1//-/_}.exe" ;;
        *) echo "sync-server-${1//-/_}" ;;
    esac
}

docker_platforms() {
    local arch images platforms="" emulators=""

    while read -r _ _ arch images _; do
        [[ $images == both || $images == "$1" ]] || continue

        platforms+="${platforms:+,}linux/$arch"

        if [[ $arch != amd64 ]]; then
            emulators+="${emulators:+,}${arch%%/*}"
        fi
    done < <(server_targets)

    printf 'platforms=%s\nemulators=%s\n' "$platforms" "$emulators"
}

build_server() {
    local target=$1 linker triple
    local args=(build --locked --release --target "$target")

    while read -r triple _ _ _ linker _; do
        if [[ $triple == "$target" ]]; then
            args+=(--config "target.$target.linker='$linker'")
            break
        fi
    done < <(server_targets)

    rustup target add "$target"
    cargo "${args[@]}"
}

build_docker_server() {
    local target arch packages deps

    if [[ $BUILDARCH == "$TARGETARCH" ]]; then
        cargo build --locked --release
        cp target/release/sync_server /sync_server
        return
    fi

    while read -r target _ arch _ _ packages; do
        [[ ${arch%%/*} == "$TARGETARCH" ]] || continue

        read -r -a deps <<< "$packages"
        apt-get update
        apt-get install -y --no-install-recommends "${deps[@]}"

        build_server "$target"
        cp "target/$target/release/sync_server" /sync_server
        return
    done < <(server_targets)

    echo "Unsupported target architecture: $TARGETARCH" >&2
    return 1
}
