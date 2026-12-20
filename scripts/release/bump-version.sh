#!/usr/bin/env bash

set -euo pipefail

if (( $# != 1 )) || [[ ! $1 =~ ^(patch|minor|major)$ ]]; then
    echo "Usage: $0 {patch|minor|major}" >&2
    exit 1
fi

bump=$1

cd "$(dirname "$0")/../.."
changes=$(git status --porcelain)

if [[ -n $changes ]]; then
    echo "Your working directory is not clean. Please commit or stash your changes before proceeding." >&2
    exit 1
fi

cargo install cargo-edit --force

echo "Bumping sync-server versions"
(cd sync-server && cargo set-version --bump "$bump")

echo "Bumping frontend versions"
(cd frontend && npm version "$bump" --workspaces)

# BRAT reads the manifest from the repository root.
cp frontend/obsidian-plugin/manifest.json manifest.json

npx -C frontend prettier --write "**/*.{ts,js,json,md,yml,yaml}"

tag=$(node -p "require('./frontend/obsidian-plugin/package.json').version")
git add .
git commit -m "Bump versions to $tag"
git push

echo "Tagging $tag"
git tag -a "$tag" -m "Release $tag"
git push origin "$tag"
