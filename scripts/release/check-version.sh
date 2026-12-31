#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
source scripts/release/common.sh
scripts/utils/prerequisites.sh node

# Only a stable version tag may move the latest downloads and registry tags.
version=${GITHUB_REF_NAME#v}

if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Expected a release tag such as 1.2.3, got $GITHUB_REF_NAME" >&2
    exit 1
fi

version_files

node -e '
    const [tag, ...files] = process.argv.slice(1);

    for (const file of files) {
        if (require("./" + file).version !== tag) {
            throw new Error(file + " does not match " + tag);
        }
    }
' "$version" "${manifests[@]}"

if [[ $(server_version) != "$version" ]]; then
    echo "sync-server/Cargo.toml does not match $GITHUB_REF_NAME" >&2
    exit 1
fi
