#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../docs"
../scripts/utils/check-node.sh

npm ci
npm run format:check
npm run spell:check

npm run build
