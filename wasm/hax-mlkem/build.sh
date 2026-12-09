#!/usr/bin/env bash
# Repeatable build: official rustup toolchain + wasm32-unknown-unknown target.
#   rustup target add wasm32-unknown-unknown
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --release --locked --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/hax_mlkem.wasm ../../public/wasm/hax_mlkem.wasm
sha256sum ../../public/wasm/hax_mlkem.wasm
