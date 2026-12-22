#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

image=$(docker build --no-cache -q -f sync-server/Dockerfile .)
echo "SYNC_FUZZ_IMAGE=$image" >> "$GITHUB_ENV"
