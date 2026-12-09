# Thestickerator

Thestickerator converts images and videos to looping Signal stickers on macOS. Every export is a square APNG under 300,000 bytes and at most three seconds long.

## Run on macOS

Use Bun 1.4.2 or newer, Rust 1.100.1, Xcode with a macOS SDK of 26 or newer, and Swift 6.4 or newer. Install the media tools with Homebrew.

```sh
brew install ffmpeg gallery-dl
```

Thestickerator checks your login shell’s PATH and common install locations, including Homebrew. Use FFmpeg 9 or newer for animated WebP. The Instagram field uses `gallery-dl` and may fail when Instagram requires a login. When that happens, open the post and add a local copy.

Clone Expo Exact and check out the commit recorded in `exact.mjs`.

```sh
git clone https://github.com/expo/exact.git ../exact
git -C ../exact checkout --detach accc54f920d4f54a1e4fade3c1bd19220d1a0163
EXACT=../exact bun ../exact/scripts/exact.mjs setup
EXACT=../exact bun run start
```

If you installed Swift as a separate toolchain, prefix the build command with `TOOLCHAINS=swift`. Exact recommends about 20 GB of free disk space for a cold native build.

## Use the app

Drop files on the window or use **Choose Files…**. For a clip over three seconds, move **Start** to scrub the preview, set **Length**, and use **Play Clip** to check the selection. Click **Convert Clip** to add it to the results. Select a result to preview it and choose **Save APNG…**. **Save All…** saves every ready sticker to one folder.

## Core and checks

`src/sticker.ts` owns media import, clip validation, preview generation, compression, and APNG checks. It takes a `Workspace` for file access, subprocesses, and progress events. A CLI or MCP client can supply that interface and call the same functions. `app.ts` binds the interface to Exact and connects the output to the Mac file pickers.

Run `bun test` for end-to-end media checks with FFmpeg. To run the window checks against the app you built, set `EXACT_MAC_BIN` to `Contents/MacOS/Thestickerator` inside the app bundle, then run `bun exact.mjs test macos`.
