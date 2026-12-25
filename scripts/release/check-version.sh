#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

# Only a stable version tag may move the latest downloads and registry tags.
version=${GITHUB_REF_NAME#v}

if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Expected a release tag such as 1.2.3, got $GITHUB_REF_NAME" >&2
    exit 1
fi

for file in frontend/local-client-cli/package.json frontend/obsidian-plugin/manifest.json; do
    if ! grep -Fq "\"version\": \"$version\"" "$file"; then
        echo "$file does not match $GITHUB_REF_NAME" >&2
        exit 1
    fi
done

if ! grep -Fxq "version = \"$version\"" sync-server/Cargo.toml; then
    echo "sync-server/Cargo.toml does not match $GITHUB_REF_NAME" >&2
    exit 1
fi
