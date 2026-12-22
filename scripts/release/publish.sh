#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."

releases="$GITHUB_SERVER_URL/api/v1/repos/$GITHUB_REPOSITORY/releases"
auth="Authorization: token $GITHUB_TOKEN"
payload=$(jq -n --arg tag "$GITHUB_REF_NAME" '{tag_name: $tag, name: $tag, draft: true}')

id=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' --data "$payload" "$releases" | jq -er '.id')

for file in release/*; do
    curl -fsS -H "$auth" -F "attachment=@$file" "$releases/$id/assets?name=${file##*/}"
done
