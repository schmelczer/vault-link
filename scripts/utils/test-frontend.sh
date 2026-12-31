#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
scripts/utils/prerequisites.sh node npm frontend

cd frontend
npm run build
node ../scripts/check-generated.mjs
npm run check

# The standalone pretest hooks would rebuild the CLI and sync client.
npm test --ignore-scripts
