#!/usr/bin/env bash

set -euo pipefail

if (( $# != 1 )) || [[ ! $1 =~ ^(patch|minor|major)$ ]]; then
    echo "Usage: $0 {patch|minor|major}" >&2
    exit 1
fi

bump=$1

cd "$(dirname "$0")/../.."
source scripts/release/common.sh

changes=$(git status --porcelain)

if [[ -n $changes ]]; then
    echo "Your working directory is not clean. Please commit or stash your changes before proceeding." >&2
    exit 1
fi

scripts/utils/check-node.sh
command -v cargo-set-version >/dev/null || cargo install cargo-edit --locked

echo "Bumping sync-server versions"
(cd sync-server && cargo set-version --bump "$bump")

tag=$(server_version)
version_files

echo "Bumping frontend versions to $tag"
(cd frontend && npm version "$tag" --no-git-tag-version "${workspace_args[@]}")

# BRAT and webpack both use the root manifest.
node -e '
    const manifest = require("./manifest.json");
    manifest.version = process.argv[1];

    require("node:fs").writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
' "$tag"

manifests+=(frontend/package-lock.json)
frontend/node_modules/.bin/prettier --write "${manifests[@]}"

GITHUB_REF_NAME="$tag" scripts/release/check-version.sh
git add -- "${manifests[@]}" sync-server/Cargo.toml sync-server/Cargo.lock
git commit -m "Bump versions to $tag"
git push

echo "Tagging $tag"
git tag -a "$tag" -m "Release $tag"
git push origin "$tag"
