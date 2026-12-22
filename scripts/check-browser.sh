#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/install-frontend.sh --workspace sync-client --workspace vaultlink-web
npm --prefix frontend run build --workspace vaultlink-web

scripts/utils/test-browsers.sh
