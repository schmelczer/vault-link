#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

node frontend/sync-fuzz/run.ts --sweep --cases 16 --clients 6 \
    --join-files 28 --file-bytes 32768 --artifacts "$E2E_ARTIFACTS/sweep"
