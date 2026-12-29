#!/bin/sh
# Run from the project root. Enable index checks on commit with
# git config core.hooksPath .githooks
set -eu
cd "$(dirname "$0")/.."
# The parent records a successful run only for a stable working tree.
if [ "${1:-}" != "--suite" ]; then
    exec python3 -I scripts/product.py run "$@"
fi
shift
python3 -I scripts/privacy.py --worktree
python3 -I scripts/privacy.py "$@"
python3 -I -m unittest discover -s tests -p '*_test.py'
for file in web/*.js; do node --check "$file"; done
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
node --test --test-concurrency=1 tests/*.test.mjs
if [ "${DISPATCHER_TEST_DOM:-0}" = 1 ]; then
    for scenario in tests/*-dom.mjs; do node "$scenario"; done
fi
