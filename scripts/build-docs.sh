#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."
scripts/utils/prerequisites.sh node npm

cd docs

npm ci
npm run format:check
npm run spell

npm run build
