#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/utils/prerequisites.sh node npm cargo rustc frontend

npm --prefix frontend run build --workspace sync-client --workspace vaultlink-web
(cd sync-server && cargo build --locked)

if [[ -z ${CHROMIUM_PATH:-} ]]; then
    npm --prefix frontend exec -- playwright install chromium
fi

VAULTLINK_TEST_BROWSER=chromium node --test frontend/web-app/scripts/screenshots.mjs
