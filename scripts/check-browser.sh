#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/utils/prerequisites.sh node npm cargo rustc frontend
npm --prefix frontend run build --workspace sync-client --workspace vaultlink-web

scripts/utils/test-browsers.sh
