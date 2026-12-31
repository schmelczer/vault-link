#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/check-server.sh "$@"
scripts/check-frontend.sh "$@"

# The frontend check already built the sync client and web app.
scripts/utils/test-browsers.sh
