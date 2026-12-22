#!/usr/bin/env bash

set -euo pipefail

host=${GITHUB_SERVER_URL#*://}
host=${host%%/*}

echo "host=$host" >> "$GITHUB_OUTPUT"
echo "image=$host/$GITHUB_REPOSITORY$IMAGE_SUFFIX" >> "$GITHUB_OUTPUT"
