# autosticker

autosticker converts images and videos to looping Signal stickers on macOS. Every export is a square APNG under 300,000 bytes and at most three seconds long.

## Install on macOS

Download the DMG from [GitHub Releases](https://github.com/itsjling/autosticker/releases). Open it and drag **autosticker** into **Applications**. The app includes FFmpeg and ffprobe for converting local files.

## Build on macOS

Use Bun 1.4.2 or newer, Rust 1.100.1, Xcode with a macOS SDK of 26 or newer, Swift 6.4 or newer, and `pkg-config` (`brew install pkg-config`). The build compiles the bundled media tools from pinned FFmpeg and libwebp sources.

Clone Expo Exact and check out the commit recorded in `exact.mjs`.

```sh
git clone https://github.com/expo/exact.git ../exact
git -C ../exact checkout --detach accc54f920d4f54a1e4fade3c1bd19220d1a0163
EXACT=../exact bun ../exact/scripts/exact.mjs setup
EXACT=../exact bun run start
```

If you installed Swift as a separate toolchain, prefix the build command with `TOOLCHAINS=swift`. Exact recommends about 20 GB of free disk space for a cold native build.

Use `bun run dev` for live reload. Local builds use **autosticker Dev** and the bundle ID `com.jling.autosticker.dev`, so the development app has its own settings and can run beside the release. Exact ad-hoc signs the development app for local use without a Developer ID certificate.

The macOS build commands patch Finder drag-and-drop and Save As filename handling in the pinned Exact checkout. For direct Exact builds, run `bun run prepare:mac` first and use `EXACT_IDENTITY=- bun exact.mjs mac --variant dev`.

## Sign and release a macOS build

1. Create a certificate signing request in **Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority**. Choose **Saved to disk**. Keychain Access keeps the private key on this Mac.
2. In the Apple Developer portal, choose your release team, create a **Developer ID Application** certificate, and upload the request. Download the `.cer` file and open it to install it on the Mac that made the request. If Xcode reports that only the Account Holder can issue the certificate, use the portal to check the role and create it. [Apple's certificate guide](https://developer.apple.com/help/account/certificates/create-developer-id-certificates)
3. Install `asc` and save an App Store Connect team API key for the same team. If `asc` already has that team's key, use the existing profile. [asc CLI](https://asccli.sh/) · [Apple's API key guide](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)

   ```sh
   asc auth login --name autosticker --key-id YOUR_KEY_ID \
     --issuer-id YOUR_ISSUER_ID --private-key /path/to/AuthKey.p8
   ASC_PROFILE=autosticker asc notarization list --limit 1
   ```

From the project root, pass the release version and a new build number.

```sh
TOOLCHAINS=swift ASC_PROFILE=autosticker bun run release:mac 0.1.0 1
```

Use your profile name or omit `ASC_PROFILE` to use the default. If the keychain has more than one Developer ID Application identity, run `security find-identity -v -p codesigning` and set `EXACT_DEVELOPER_ID` to the chosen identity's SHA-1. Allow Keychain access if macOS prompts for the signing key or the `asc` API key.

The script builds for the Mac's architecture, signs the app and disk image, submits the disk image to Apple, staples the ticket, and checks Gatekeeper. Find the finished DMG in `target/dist/`. If Apple rejects the submission, inspect it with `asc notarization log --id SUBMISSION_ID --fetch`.

Attach `.exact/ffmpeg-packaging/autosticker-media-tools-source.tar` with the DMG. The archive contains the FFmpeg and libwebp sources, license notices, and the build script. Before publishing, test app launch, conversion, and export on another Mac.

## Use the app

Drop files on the window, or open **New Sticker** and click **Choose Files…**. For a video over three seconds, drag the filmstrip handles or enter **Start** and **End** times. Use **Play Selection** to check the clip, then click **Make Sticker**. Click **Cancel** during conversion to stop and edit the clip again. Images pause and can be resumed.

The **Stickers** sidebar shows your newest stickers and drafts first and keeps them across launches. Command-click to select individual stickers, or Shift-click to select a range. **Save** exports the ready stickers in the selection. **Delete** removes the selected items and their files from the app's library. Copies you export stay in their destination folder.

## Core and checks

`src/sticker.ts` owns media import, clip validation, preview generation, compression, and APNG checks. It takes a `Workspace` for file access, subprocesses, and progress events. A CLI or MCP client can supply that interface and call the same functions. `app.ts` binds the interface to Exact and connects the output to the Mac file pickers.

Install FFmpeg on the test machine (`brew install ffmpeg`) and run `bun test` for end-to-end media checks. For window checks, set `EXACT_MAC_BIN` to the full path to `Contents/MacOS/autosticker Dev` inside the development app, then run `bun exact.mjs test macos --variant dev`.

The `AUTOSTICKER_INSTAGRAM_IMPORT` flag enables Instagram links in **autosticker Dev**. Production builds disable the flag. `gallery-dl` handles photos and carousels. For public videos it can't fetch, install a current [standalone macOS build of yt-dlp](https://github.com/yt-dlp/yt-dlp/releases/latest) as `~/.local/bin/yt-dlp`, or install the Python build with the `curl-cffi` extra.

To test a live Reel, paste it into **New Sticker** in the dev app and check that the clip opens in the editor. `bun test` replays a `gallery-dl` 401 and checks that `yt-dlp` output reaches the media probe.
