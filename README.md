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

## Sign and release a macOS build

1. Create a certificate signing request in **Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority**. Choose **Saved to disk**. Keychain Access keeps the private key on this Mac.
2. In the Apple Developer portal, choose your release team, create a **Developer ID Application** certificate, and upload the request. Download the `.cer` file and open it to install it on the Mac that made the request. If Xcode reports that only the Account Holder can issue the certificate, use the portal to check the role and create it. [Apple's certificate guide](https://developer.apple.com/help/account/certificates/create-developer-id-certificates)
3. Install `asc` and save an App Store Connect team API key for the same team. If `asc` already has that team's key, use the existing profile. [asc CLI](https://asccli.sh/) · [Apple's API key guide](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)

   ```sh
   asc auth login --name thestickerator --key-id YOUR_KEY_ID \
     --issuer-id YOUR_ISSUER_ID --private-key /path/to/AuthKey.p8
   ASC_PROFILE=thestickerator asc notarization list --limit 1
   ```

From the project root, pass the release version and a new build number.

```sh
TOOLCHAINS=swift ASC_PROFILE=thestickerator bun run release:mac 0.1.0 1
```

Use your profile name or omit `ASC_PROFILE` to use the default. If the keychain has more than one Developer ID Application identity, run `security find-identity -v -p codesigning` and set `EXACT_DEVELOPER_ID` to the chosen identity's SHA-1. Allow Keychain access if macOS prompts for the signing key or the `asc` API key.

The script builds for the Mac's architecture, signs the app and disk image, submits the disk image to Apple, staples the ticket, and checks Gatekeeper. Find the finished DMG in `target/dist/`. If Apple rejects the submission, inspect it with `asc notarization log --id SUBMISSION_ID --fetch`.

Before publishing, download the DMG on another Mac and test app launch, conversion, and export. Include `brew install ffmpeg` in the release notes. Add `brew install gallery-dl` for users who want Instagram imports.

## Use the app

Drop files on the window or use **Choose Files…**. For a clip over three seconds, move **Start** to scrub the preview, set **Length**, and use **Play Clip** to check the selection. Click **Convert Clip** to add it to the results. Select a result to preview it and choose **Save APNG…**. **Save All…** saves every ready sticker to one folder.

## Core and checks

`src/sticker.ts` owns media import, clip validation, preview generation, compression, and APNG checks. It takes a `Workspace` for file access, subprocesses, and progress events. A CLI or MCP client can supply that interface and call the same functions. `app.ts` binds the interface to Exact and connects the output to the Mac file pickers.

Run `bun test` for end-to-end media checks with FFmpeg. To run the window checks against the app you built, set `EXACT_MAC_BIN` to `Contents/MacOS/Thestickerator` inside the app bundle, then run `bun exact.mjs test macos`.
