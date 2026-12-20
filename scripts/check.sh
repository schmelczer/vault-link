#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
    echo "Usage: $0 [--fix] [server|frontend|browser]" >&2
    exit 2
}

fix=false

if [[ ${1:-} == --fix ]]; then
    fix=true
    shift
fi

(( $# <= 1 )) || usage

check_server() (
    cd sync-server

    # The binding check runs the export tests in an empty directory.
    cargo test --locked -- --skip export_bindings

    if "$fix"; then
        cargo clippy --locked --all-targets --all-features --fix --allow-dirty --allow-staged
        cargo fmt --all
        ../scripts/update-api-types.sh
    else
        cargo clippy --locked --all-targets --all-features
        cargo fmt --all -- --check
        ../scripts/update-api-types.sh --check
    fi

    command -v cargo-machete >/dev/null || cargo install cargo-machete --locked --version 0.9.1
    cargo machete
)

install_frontend() {
    scripts/utils/check-node.sh

    if "$fix"; then
        npm --prefix frontend install
    else
        npm --prefix frontend ci
    fi
}

check_frontend() (
    cd frontend

    npm run build
    npm run check --workspaces --if-present
    npm run check:fuzz

    npm test
    npm run test:eslint
    node --test ../scripts/e2e-runner.test.mjs sync-fuzz/*.test.ts

    # Report both style checks even when one fails or still needs manual fixes.
    lint_command=(npm run lint)
    format=--check

    if "$fix"; then
        lint_command+=(-- --fix)
        format=--write
    fi

    status=0
    "${lint_command[@]}" || status=1

    cd ..
    frontend/node_modules/.bin/prettier "$format" --ignore-path .gitignore --ignore-path .prettierignore \
        '**/*.{ts,js,json,md,yml,yaml}' || status=1

    exit "$status"
)

check_browsers() (
    (cd sync-server && cargo build --locked)

    cd frontend
    npm exec -- playwright install --with-deps chromium webkit

    VAULTLINK_TEST_BROWSER=chromium npm run test:browser -w vaultlink-web
    VAULTLINK_TEST_BROWSER=webkit npm run test:browser -w vaultlink-web
)

case ${1:-all} in
    server)   check_server ;;
    frontend) install_frontend; check_frontend ;;
    browser)
        install_frontend
        (cd frontend && npm run build -w vaultlink-web)
        check_browsers
        ;;
    all)
        check_server
        install_frontend
        check_frontend
        check_browsers
        ;;
    *) usage ;;
esac
