#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
source scripts/release/targets.sh

apt=(apt-get)

if (( EUID != 0 )); then
    apt=(sudo apt-get)
fi

packages=(qemu-user curl jq zip unzip)

while read -r _ _ arch _ _ cross; do
    # The release runner already has the native amd64 toolchain.
    [[ $arch != amd64 ]] || continue

    read -r -a deps <<< "$cross"
    packages+=("${deps[@]}")
done < <(server_targets)

"${apt[@]}" update
"${apt[@]}" install -y "${packages[@]}"
