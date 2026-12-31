#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."
scripts/utils/prerequisites.sh node npm cargo rustc mkcert frontend

cd frontend

exec ./node_modules/.bin/concurrently --kill-others --names server,web --passthrough-arguments \
    "cd ../sync-server && cargo run --locked -- config-dev.yml" \
    "npm run dev -w vaultlink-web -- {@}" -- "$@"
