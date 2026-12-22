#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

scripts/install-frontend.sh --workspace sync-client --workspace local-client-cli
npm --prefix frontend run build --workspace sync-client --workspace local-client-cli
