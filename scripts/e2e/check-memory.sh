#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

scripts/load-test.py --cgroup "$SYNC_FUZZ_IMAGE" --conflicts --timeout 600 \
    1x0 1x4096 1x16777216 1x268435457 1x1073741824
