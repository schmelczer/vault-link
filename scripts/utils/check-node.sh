#!/usr/bin/env bash

set -euo pipefail

required=$(cat "$(dirname "$0")/../../.nvmrc")
actual=$(node -p 'process.versions.node')

if [[ ${actual%%.*} != "$required" ]]; then
    echo "Expected Node.js $required.x, found $actual" >&2
    exit 1
fi
