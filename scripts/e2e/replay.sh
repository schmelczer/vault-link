#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

node frontend/sync-fuzz/run.ts --corpus --races --cases 4 --artifacts "$E2E_ARTIFACTS/replay"
