#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../sync-server"

cargo install cargo-audit --locked --version 0.23.0
cargo audit
