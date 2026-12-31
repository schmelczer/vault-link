#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

scripts/utils/prerequisites.sh node npm cargo

npm ci --prefix frontend
npm ci --prefix docs
(cd sync-server && cargo fetch --locked)
