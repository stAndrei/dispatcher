#!/bin/sh
# Run from the project root. Enable index checks on commit with
# git config core.hooksPath .githooks
set -eu
python3 -I scripts/privacy.py --worktree
python3 -I scripts/privacy.py "$@"
python3 -I -m unittest discover -s tests -p '*_test.py'
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
node --test --test-concurrency=1 tests/*.test.mjs
