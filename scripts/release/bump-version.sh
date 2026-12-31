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

echo "Bumping frontend versions"
(cd frontend && npm version "$bump" "${workspace_args[@]}")

# BRAT reads the manifest from the repository root.
cp frontend/obsidian-plugin/manifest.json manifest.json

manifests+=(frontend/package-lock.json)
frontend/node_modules/.bin/prettier --write "${manifests[@]}"

tag=$(node -p "require('./frontend/obsidian-plugin/package.json').version")
GITHUB_REF_NAME="$tag" scripts/release/check-version.sh
git add -- "${manifests[@]}" sync-server/Cargo.toml sync-server/Cargo.lock
git commit -m "Bump versions to $tag"
git push

echo "Tagging $tag"
git tag -a "$tag" -m "Release $tag"
git push origin "$tag"
