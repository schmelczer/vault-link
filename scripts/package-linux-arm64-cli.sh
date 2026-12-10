#!/usr/bin/env bash
# Package the webpack outputs built by the frontend workspace.
set -euo pipefail

dist="$(cd "$(dirname "$0")/../frontend/local-client-cli/dist" && pwd)"
output_dir="${1:-$dist}"
mkdir -p "$output_dir"
work=$(mktemp -d "$output_dir/.cli-package.XXXXXX")
trap 'rm -rf "$work"' EXIT

node_version=v24.24.0
node_dist="node-$node_version-linux-arm64"
# From https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
sha256=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
(
    cd "$work"
    curl --fail --silent --show-error --location --retry 3 \
        "https://nodejs.org/dist/$node_version/$node_dist.tar.xz" -o node.tar.xz
    printf '%s  node.tar.xz\n' "$sha256" | sha256sum -c -
    tar -xJf node.tar.xz "$node_dist/bin/node" "$node_dist/LICENSE"
    mkdir client
    mv "$node_dist/bin/node" client/node
    mv "$node_dist/LICENSE" client/NODE-LICENSE
    cp "$dist/cli.js" client/
    tar --format=ustar -czf archive.tar.gz -C client node cli.js NODE-LICENSE
)
mv "$work/archive.tar.gz" "$output_dir/local-client-cli-linux-aarch64.tar.gz"
