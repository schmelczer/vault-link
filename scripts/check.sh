#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

source scripts/utils/prerequisites.sh

check_flags "$@"
require_tools cargo rustc

scripts/check-fast.sh "$@"
scripts/check-server.sh "$@"
scripts/utils/test-frontend.sh

# The frontend check already built the sync client and web app.
scripts/utils/test-browsers.sh
