#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../frontend"
../scripts/utils/check-node.sh

npm ci "$@"
