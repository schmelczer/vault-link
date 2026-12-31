#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."
source scripts/utils/prerequisites.sh

check_flags "$@"
require_tools cargo rustc

cd sync-server

# The binding check runs the export tests in an empty directory.
cargo test --locked -- --skip export_bindings

if [[ ${1:-} == --fix ]]; then
    cargo clippy --locked --all-targets --all-features --fix --allow-dirty --allow-staged -- -D warnings
    cargo fmt --all
    ../scripts/update-api-types.sh
else
    cargo clippy --locked --all-targets --all-features -- -D warnings
    cargo fmt --all -- --check
    ../scripts/update-api-types.sh --check
fi

command -v cargo-machete >/dev/null || cargo install cargo-machete --locked --version 0.9.1
cargo machete
