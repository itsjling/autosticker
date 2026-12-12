#!/bin/sh
set -eu

root=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
cache="$root/.exact/ffmpeg-packaging"
output="$root/media-tools"
ffmpeg=ffmpeg-9.1
webp=libwebp-1.6.0
source="$cache/autosticker-media-tools-source.tar"
stamp="$(uname -m) $(shasum -a 256 "$0" | cut -d ' ' -f 1)"

if [ -x "$output/bin/ffmpeg" ] && [ -x "$output/bin/ffprobe" ] &&
   [ -f "$source" ] && [ -f "$output/.build" ] &&
   [ "$(cat "$output/.build")" = "$stamp" ]; then
    exit 0
fi

if [ "$(uname -s)" != Darwin ]; then
    echo "Build the bundled media tools on macOS." >&2
    exit 1
fi
pkg_config=$(command -v pkg-config) || {
    echo "Install pkg-config on the build Mac to build the bundled media tools." >&2
    exit 1
}

mkdir -p "$cache"
work=$(mktemp -d "$cache/build.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

download() {
    filename=$1
    checksum=$2
    url=$3
    if [ ! -f "$cache/$filename" ]; then
        curl --fail --silent --show-error --location --retry 2 "$url" -o "$work/$filename"
        (cd "$work" && printf '%s  %s\n' "$checksum" "$filename" | shasum -a 256 -c -)
        mv "$work/$filename" "$cache/$filename"
    fi
    (cd "$cache" && printf '%s  %s\n' "$checksum" "$filename" | shasum -a 256 -c -)
}

download "$ffmpeg.tar.xz" 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433 \
    "https://ffmpeg.org/releases/$ffmpeg.tar.xz"
download "$webp.tar.gz" e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564 \
    "https://storage.googleapis.com/downloads.webmproject.org/releases/webp/$webp.tar.gz"

tar -xf "$cache/$ffmpeg.tar.xz" -C "$work"
tar -xf "$cache/$webp.tar.gz" -C "$work"
jobs=$(sysctl -n hw.logicalcpu)
prefix="$work/webp"
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export MACOSX_DEPLOYMENT_TARGET=14.0
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
unset PKG_CONFIG_PATH

(
    cd "$work/$webp"
    echo "Building libwebp"
    ./configure --prefix="$prefix" --disable-shared --enable-static \
        --disable-dependency-tracking --disable-png --disable-jpeg --disable-tiff --disable-gif
    make -j "$jobs" -C sharpyuv
    make -j "$jobs" -C src
    make -C sharpyuv install
    make -C src install
)

(
    cd "$work/$ffmpeg"
    echo "Building FFmpeg and ffprobe"
    ./configure --cc=/usr/bin/clang --disable-shared --enable-static \
        --disable-autodetect --disable-gpl --disable-version3 --disable-nonfree \
        --disable-debug --disable-doc --disable-ffplay --disable-avdevice \
        --disable-network --disable-x86asm --enable-zlib --enable-videotoolbox \
        --pkg-config="$pkg_config" --pkg-config-flags=--static --enable-libwebp \
        --disable-encoders --enable-encoder=apng,h264_videotoolbox,libwebp_anim,png,rawvideo,wrapped_avframe
    make -j "$jobs" ffmpeg ffprobe
)

mkdir -p "$output/bin" "$output/licenses"
install -m 755 "$work/$ffmpeg/ffmpeg" "$work/$ffmpeg/ffprobe" "$output/bin"
install -m 644 "$work/$ffmpeg/COPYING.LGPLv2.1" "$output/licenses/FFmpeg-LGPL-2.1.txt"
install -m 644 "$work/$webp/COPYING" "$output/licenses/libwebp-COPYING.txt"
install -m 644 "$work/$webp/PATENTS" "$output/licenses/libwebp-PATENTS.txt"
cat > "$output/licenses/NOTICE.txt" <<'NOTICE'
autosticker runs FFmpeg and ffprobe as separate programs under the GNU Lesser
General Public License, version 2.1 or later. https://ffmpeg.org/
These programs include libwebp under the BSD 3-Clause license.
The corresponding source archives and build script are in
autosticker-media-tools-source.tar on the GitHub Releases page.
https://github.com/itsjling/autosticker/releases
NOTICE

tar -cf "$work/source.tar" -C "$cache" "$ffmpeg.tar.xz" "$webp.tar.gz" \
    -C "$root" scripts/prepare-media-tools.sh -C "$output" licenses
mv "$work/source.tar" "$source"
printf '%s\n' "$stamp" > "$output/.build"
