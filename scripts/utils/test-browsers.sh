#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

(cd sync-server && cargo build --locked)

cd frontend

npm run test:unicode -w sync-client

npm exec -- playwright install --with-deps chromium webkit

VAULTLINK_TEST_BROWSER=chromium npm run test:browser -w vaultlink-web
VAULTLINK_TEST_BROWSER=webkit npm run test:browser -w vaultlink-web
