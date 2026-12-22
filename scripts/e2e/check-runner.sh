#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

npm --prefix frontend run check:fuzz
node --test frontend/sync-fuzz/*.test.ts

bash frontend/sync-fuzz/test-media.sh
