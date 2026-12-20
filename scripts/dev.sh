#!/usr/bin/env bash

set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../frontend"

exec ./node_modules/.bin/concurrently --kill-others --names server,web --passthrough-arguments \
    "cd ../sync-server && cargo run --locked -- config-e2e.yml" \
    "npm run dev -w vaultlink-web -- {@}" -- "$@"
