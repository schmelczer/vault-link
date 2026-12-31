#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/check-fast.sh "$@"
scripts/utils/test-frontend.sh
