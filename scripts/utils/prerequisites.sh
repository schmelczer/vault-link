#!/usr/bin/env bash

# Source from the repository root. Report all missing tools before starting work.
check_flags() {
    if (( $# > 1 )) || [[ $# == 1 && $1 != --fix ]]; then
        echo "Usage: $0 [--fix]" >&2
        exit 2
    fi
}

require_tools() {
    local tool required actual missing=0

    for tool in "$@"; do
        case "$tool" in
            frontend)
                if [[ ! -x frontend/node_modules/.bin/webpack ]]; then
                    echo "Missing frontend dependencies. Run scripts/bootstrap.sh." >&2
                    missing=1
                fi
                continue
                ;;
            node)
                required=$(<.nvmrc)
                actual=$(node -p 'process.versions.node' 2>/dev/null || true)

                if [[ ${actual%%.*} != "$required" ]]; then
                    echo "Expected Node.js $required.x, found ${actual:-none}. With nvm, run nvm install && nvm use." >&2
                    missing=1
                fi
                continue
                ;;
        esac

        if ! command -v "$tool" >/dev/null; then
            echo "Missing prerequisite: $tool" >&2
            missing=1
        elif [[ $tool == docker ]] && ! docker info >/dev/null 2>&1; then
            echo "Start Docker or select a running Docker context." >&2
            missing=1
        fi
    done

    return "$missing"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    set -euo pipefail

    cd "$(dirname "$0")/../.."
    require_tools "$@"
fi
