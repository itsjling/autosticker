#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
checkout=${EXACT:-${EXACT2:-.exact/checkout}}
if [ ! -f "$checkout/scripts/app-cli.mjs" ]; then
    bun exact.mjs --help >/dev/null
fi

patch="$PWD/patches/exact-macos-file-drop.patch"
if ! git -C "$checkout" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$checkout" apply "$patch"
fi
