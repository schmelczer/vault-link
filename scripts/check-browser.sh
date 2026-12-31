#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/utils/check-node.sh
npm --prefix frontend run build --workspace sync-client --workspace vaultlink-web

scripts/utils/test-browsers.sh
