#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."
source scripts/utils/prerequisites.sh

check_flags "$@"
require_tools node npm frontend git shellcheck zip unzip tar sha256sum

lint=(npm --prefix frontend run lint)
format=--check

if [[ ${1:-} == --fix ]]; then
    lint+=(-- --fix)
    format=--write
fi

npm --prefix frontend run check:workflows

git ls-files --cached --others --exclude-standard -z '*.sh' | while IFS= read -r -d '' script; do
    if [[ -f $script ]]; then
        printf '%s\0' "$script"
    fi
done | xargs -0 shellcheck -x

# Always report both style checks, even when one needs manual fixes.
status=0
"${lint[@]}" || status=1
frontend/node_modules/.bin/prettier "$format" --ignore-path .gitignore --ignore-path .prettierignore \
    '**/*.{ts,mts,js,mjs,cjs,css,svelte,json,md,yml,yaml}' '!docs/**' || status=1

if (( status != 0 )); then
    exit "$status"
fi

npm --prefix frontend run check:duplicates
npm --prefix frontend run check:structure
npm --prefix frontend run test:lint
node --test scripts/*.test.mjs
