#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
source scripts/release/common.sh
scripts/utils/prerequisites.sh node npm sha256sum curl jq

publish_cli() (
    registry="$GITHUB_SERVER_URL/api/packages/${GITHUB_REPOSITORY%/*}/npm/"
    archive=./release/vault-link-cli.tgz
    version=${GITHUB_REF_NAME#v}

    npmrc=$(mktemp)
    trap 'rm -f "$npmrc"' EXIT

    # npm expands the variable at read time. Keep the token out of the file.
    # shellcheck disable=SC2016
    printf '%s:_authToken=${PACKAGES_TOKEN}\n' "${registry#*:}" > "$npmrc"
    export NPM_CONFIG_USERCONFIG="$npmrc"

    # A retry after the npm upload must use the same immutable package.
    if ! npm view --registry "$registry" "vault-link-cli@$version" version >/dev/null 2>&1; then
        npm publish --registry "$registry" --tag latest --ignore-scripts "$archive"
    fi

    url=$(npm view --registry "$registry" vault-link-cli@latest dist.tarball)
    curl -fsSL --retry 3 "$url" | cmp "$archive" -
)

verify_release release

: "${PACKAGES_TOKEN:?Set PACKAGES_TOKEN to a Forgejo token with write:package access}"

releases="$GITHUB_SERVER_URL/api/v1/repos/$GITHUB_REPOSITORY/releases"
auth="Authorization: token $GITHUB_TOKEN"

# Resume an interrupted upload without touching a published release.
draft=$(curl -fsS -H "$auth" "$releases?draft=true" |
    jq -c --arg tag "$GITHUB_REF_NAME" '.[] | select(.draft and .tag_name == $tag)')

if [[ -z $draft ]]; then
    payload=$(jq -n --arg tag "$GITHUB_REF_NAME" '{tag_name: $tag, name: $tag, draft: true}')
    draft=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' --data "$payload" "$releases")
fi

# Reject stale assets from an earlier attempt before replacing any files.
if ! jq -e --args '
    all(.assets[]?; ("release/" + .name) as $path | $ARGS.positional | index($path) != null)
' release/* <<< "$draft" >/dev/null; then
    echo "Unexpected release draft assets" >&2
    exit 1
fi

id=$(jq -er 'select(.draft) | .id' <<< "$draft")

for file in release/*; do
    name=${file##*/}
    previous=$(jq -r --arg name "$name" '.assets[]? | select(.name == $name) | .id' <<< "$draft")

    if [[ -n $previous ]]; then
        curl -fsS -H "$auth" -X DELETE "$releases/$id/assets/$previous"
    fi

    curl -fsS -H "$auth" -F "attachment=@$file" "$releases/$id/assets?name=$name" -o /dev/null
done

publish_cli

curl -fsS -H "$auth" -H 'Content-Type: application/json' -X PATCH \
    --data '{"draft":false}' "$releases/$id" | jq -e '.draft == false'

# Check the public links used in the installation guides without credentials.
for file in release/*; do
    url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/releases/download/latest/${file##*/}"
    curl -fsSL --retry 3 "$url" | cmp "$file" -
done
