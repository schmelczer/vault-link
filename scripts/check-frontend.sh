#!/usr/bin/env bash

set -euo pipefail

if (( $# > 1 )) || [[ $# == 1 && $1 != --fix ]]; then
    echo "Usage: $0 [--fix]" >&2
    exit 2
fi

cd "$(dirname "$0")/../frontend"

lint_command=(npm run lint)
format=--check

if [[ ${1:-} == --fix ]]; then
    ../scripts/utils/check-node.sh
    npm install

    lint_command+=(-- --fix)
    format=--write
else
    ../scripts/install-frontend.sh
fi

npm run build
npm run check --workspaces --if-present
npm run check:fuzz

npm test
npm run test:eslint
node --test ../scripts/e2e-runner.test.mjs sync-fuzz/*.test.ts

# Report both style checks even when one fails or still needs manual fixes.
status=0
"${lint_command[@]}" || status=1

cd ..
frontend/node_modules/.bin/prettier "$format" --ignore-path .gitignore --ignore-path .prettierignore \
    '**/*.{ts,js,json,md,yml,yaml}' || status=1

exit "$status"
