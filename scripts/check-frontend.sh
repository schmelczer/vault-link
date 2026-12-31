#!/usr/bin/env bash

set -euo pipefail

if (( $# > 1 )) || [[ $# == 1 && $1 != --fix ]]; then
    echo "Usage: $0 [--fix]" >&2
    exit 2
fi

cd "$(dirname "$0")/../frontend"

../scripts/utils/check-node.sh

lint_command=(npm run lint)
format=--check

if [[ ${1:-} == --fix ]]; then
    lint_command+=(-- --fix)
    format=--write
fi

npm run check:workflows
npm run check:duplicates

# ShellCheck also runs on inline workflow scripts through actionlint.
(
    cd ..
    git ls-files --cached --others --exclude-standard -z '*.sh' | xargs -0 shellcheck -x
)

npm run build
node ../scripts/check-generated.mjs
npm run check
npm run check:structure

# The standalone pretest hooks would rebuild the CLI and sync client.
npm test --ignore-scripts
npm run test:lint
node --test ../scripts/*.test.mjs

# Report both style checks even when one fails or still needs manual fixes.
status=0
"${lint_command[@]}" || status=1

cd ..
frontend/node_modules/.bin/prettier "$format" --ignore-path .gitignore --ignore-path .prettierignore \
    '**/*.{ts,mts,js,mjs,cjs,css,svelte,json,md,yml,yaml}' '!docs/**' || status=1

exit "$status"
