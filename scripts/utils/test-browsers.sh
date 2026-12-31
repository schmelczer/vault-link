#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
scripts/utils/prerequisites.sh node npm cargo rustc frontend

(cd sync-server && cargo build --locked)

cd frontend

npm run test:unicode -w sync-client
node --test sync-client/test/recovery.integration.mjs

if [[ ${CI:-} == true ]]; then
    npm exec -- playwright install --with-deps chromium webkit
else
    npm exec -- playwright install chromium webkit
fi

# Each suite owns its browser, temporary vaults and server ports.
jobs=${VAULTLINK_BROWSER_JOBS:-$(node -p 'require("node:os").availableParallelism() > 1 ? 2 : 1')}

./node_modules/.bin/concurrently --names chromium,webkit --max-processes "$jobs" \
    "VAULTLINK_TEST_BROWSER=chromium npm run test:browser -w vaultlink-web" \
    "VAULTLINK_TEST_BROWSER=webkit npm run test:browser -w vaultlink-web"
