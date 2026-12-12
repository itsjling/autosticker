#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
checkout=${EXACT:-${EXACT2:-.exact/checkout}}
if [ ! -f "$checkout/scripts/app-cli.mjs" ]; then
    bun exact.mjs --help >/dev/null
fi

for patch in "$PWD"/patches/exact-macos-*.patch; do
    if ! git -C "$checkout" apply --reverse --check "$patch" 2>/dev/null; then
        git -C "$checkout" apply "$patch"
    fi
done
