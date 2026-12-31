#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

if (( $# > 1 )) || [[ -n ${1:-} && $1 != --check ]]; then
    echo "Usage: $0 [--check]" >&2
    exit 2
fi

scripts/utils/prerequisites.sh cargo rustc

bindings=frontend/sync-client/src/services/types
generated=$(mktemp -d)
trap 'rm -rf "$generated"' EXIT

(cd sync-server && TS_RS_EXPORT_DIR="$generated" cargo test --locked export_bindings)

if [[ ${1:-} == --check ]]; then
    diff -ru "$bindings" "$generated"
else
    # Remove obsolete types only after the new set has been generated successfully.
    mkdir -p "$bindings"
    cp "$generated"/*.ts "$bindings/"

    for binding in "$bindings"/*.ts; do
        [[ -f "$generated/${binding##*/}" ]] || rm "$binding"
    done
fi
