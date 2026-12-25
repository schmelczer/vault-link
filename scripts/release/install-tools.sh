#!/usr/bin/env bash

set -euo pipefail

apt=(apt-get)

if (( EUID != 0 )); then
    apt=(sudo apt-get)
fi

"${apt[@]}" update
"${apt[@]}" install -y \
    gcc-aarch64-linux-gnu libc6-dev-arm64-cross libstdc++6-arm64-cross \
    gcc-arm-linux-gnueabihf libc6-dev-armhf-cross \
    musl-tools gcc-mingw-w64-x86-64 qemu-user curl jq zip unzip
