#!/bin/sh
set -eu

root=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
version=2.10.1
checksum=1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27
cache="$root/.exact/sparkle-tools"
output="$cache/$version"
archive="Sparkle-$version.tar.xz"
url="https://github.com/sparkle-project/Sparkle/releases/download/$version/$archive"

if [ -x "$output/bin/generate_keys" ] && [ -x "$output/bin/generate_appcast" ] && [ -x "$output/bin/sign_update" ]; then
    exit 0
fi

if [ "$(uname -s)" != Darwin ]; then
    echo "Sparkle release tools run on macOS." >&2
    exit 1
fi

mkdir -p "$cache"
work=$(mktemp -d "$cache/extract.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

if [ ! -f "$cache/$archive" ]; then
    curl --fail --silent --show-error --location --retry 2 "$url" -o "$work/$archive"
    (cd "$work" && printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -)
    mv "$work/$archive" "$cache/$archive"
fi
(cd "$cache" && printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -)

tar -xf "$cache/$archive" -C "$work" ./bin/generate_keys ./bin/generate_appcast ./bin/sign_update
mkdir -p "$output/bin"
install -m 755 "$work/bin/generate_keys" "$work/bin/generate_appcast" "$work/bin/sign_update" "$output/bin"
