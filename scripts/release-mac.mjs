import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync,
} from "node:fs";
import { basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(root, "app.json"), "utf8"));
const SPARKLE_VERSION = "2.10.1";
const NOTES_EXTENSIONS = new Set([".md", ".html", ".txt"]);

function usageError() {
  return new Error("Usage: bun run release:mac <version> <buildNumber> [--tag <tag>] [--notes <file>]");
}

function parseArgs(argv) {
  const [version, buildNumber, ...rest] = argv;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !/^[1-9]\d*$/.test(buildNumber ?? "")) {
    throw usageError();
  }
  let tag = `v${version}`;
  let notes = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--tag" && rest[i + 1]) {
      tag = rest[++i];
    } else if (arg === "--notes" && rest[i + 1]) {
      notes = resolve(root, rest[++i]);
    } else {
      throw usageError();
    }
  }
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) {
    throw new Error(`Invalid release tag "${tag}".`);
  }
  if (notes) {
    if (!existsSync(notes)) throw new Error(`Release notes file not found: ${notes}`);
    if (!NOTES_EXTENSIONS.has(extname(notes).toLowerCase())) {
      throw new Error("Release notes must be a .md, .html, or .txt file.");
    }
  }
  return { version, buildNumber, tag, notes };
}

function run(args, { env = process.env, capture = false } = {}) {
  const result = Bun.spawnSync(args, {
    cwd: root, env, stdin: "inherit", stdout: capture ? "pipe" : "inherit", stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    if (capture) process.stderr.write(result.stdout);
    throw new Error(`${args[0]} ${args[1] ?? ""} exited with status ${result.exitCode}.`.trim());
  }
  return capture ? result.stdout.toString().trim() : "";
}

function developerIdentity() {
  const lines = run(["security", "find-identity", "-v", "-p", "codesigning"], { capture: true });
  const identities = Array.from(lines.matchAll(/\b([A-F0-9]{40})\s+"Developer ID Application: /g), (match) => match[1]);
  const preferred = process.env.EXACT_DEVELOPER_ID?.toUpperCase();
  if (preferred && identities.includes(preferred)) return preferred;
  if (!preferred && identities.length === 1) return identities[0];
  throw new Error(identities.length === 0
    ? "Install a Developer ID Application certificate with its private key in your keychain."
    : "Set EXACT_DEVELOPER_ID to the SHA-1 of the Developer ID Application identity to use.");
}

function sparkleConfig() {
  const plist = manifest.host?.macos?.infoPlist ?? {};
  const feedUrl = plist.SUFeedURL;
  const publicKey = plist.SUPublicEDKey;
  if (typeof feedUrl !== "string" || typeof publicKey !== "string" || !publicKey) {
    throw new Error("Configure host.macos.infoPlist.SUFeedURL and SUPublicEDKey in app.json.");
  }
  const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/releases)\/latest\/download\/([^/]+)$/.exec(feedUrl);
  if (!match) {
    throw new Error(`SUFeedURL must match https://github.com/<owner>/<repo>/releases/latest/download/<file>, got ${feedUrl}`);
  }
  return {
    releasesBase: match[1],
    appcastName: match[2],
    publicKey,
    account: process.env.SPARKLE_KEY_ACCOUNT || manifest.app.id,
    edKeyFile: process.env.SPARKLE_ED_KEY_FILE || null,
  };
}

function sparkleTool(name) {
  return resolve(root, ".exact", "sparkle-tools", SPARKLE_VERSION, "bin", name);
}

function verifySparkleKey(sparkle) {
  run([process.execPath, "run", "prepare:sparkle"]);
  if (sparkle.edKeyFile) {
    if (!existsSync(sparkle.edKeyFile)) {
      throw new Error(`SPARKLE_ED_KEY_FILE not found: ${sparkle.edKeyFile}`);
    }
    return;
  }
  const current = run([sparkleTool("generate_keys"), "--account", sparkle.account, "-p"], { capture: true });
  if (current !== sparkle.publicKey) {
    throw new Error(
      `Keychain Sparkle public key for account "${sparkle.account}" does not match app.json SUPublicEDKey.\n`
      + `Expected: ${sparkle.publicKey}\n`
      + `Keychain: ${current}`,
    );
  }
}

function verifyAppcast(appcastPath, { downloadUrl, version, buildNumber }) {
  const xml = readFileSync(appcastPath, "utf8");
  for (const needle of [
    `url="${downloadUrl}"`,
    'sparkle:edSignature="',
    `<sparkle:version>${buildNumber}</sparkle:version>`,
    `<sparkle:shortVersionString>${version}</sparkle:shortVersionString>`,
  ]) {
    if (!xml.includes(needle)) {
      throw new Error(`Generated appcast.xml is missing expected entry: ${needle}`);
    }
  }
}

async function release() {
  if (process.platform !== "darwin") throw new Error("Run the release script on macOS.");
  const { version, buildNumber, tag, notes } = parseArgs(process.argv.slice(2));
  if (!Bun.which("asc")) throw new Error("Install asc and sign in with an App Store Connect API key.");
  const identity = developerIdentity();
  const sparkle = sparkleConfig();
  verifySparkleKey(sparkle);

  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const dist = resolve(root, "target", "dist");
  const baseName = `${manifest.app.name}-${version}-${buildNumber}-${arch}`;
  const dmgFilename = `${baseName}.dmg`;
  const zipFilename = `${baseName}.zip`;
  const dmgOutput = resolve(dist, dmgFilename);
  const zipOutput = resolve(dist, zipFilename);
  const appcastOutput = resolve(dist, sparkle.appcastName);
  if (existsSync(dmgOutput) || existsSync(zipOutput)) {
    throw new Error(`A release already exists for ${baseName} in ${dist}. Use a new build number.`);
  }

  run([process.execPath, "run", "prepare:mac"]);
  const buildLog = run([process.execPath, "exact.mjs", "mac", "--distribution", "--unsigned", "--json"], {
    capture: true,
    env: {
      ...process.env,
      EXACT_VARIANT: "",
      EXACT_DEVELOPER_ID: "-",
      EXACT_RUST_SIGN_IDENTITY: identity,
      EXACT_VERSION: version,
      EXACT_BUILD_NUMBER: buildNumber,
    },
  });
  const build = JSON.parse(buildLog.split("\n").at(-1));
  if (build.trust !== "production" || build.requiresResigning !== true || !build.path?.endsWith(".app")) {
    throw new Error("Exact did not return a production app for Developer ID signing.");
  }

  const checkout = resolve(root, process.env.EXACT || ".exact/checkout");
  const { signRelease } = await import(resolve(checkout, "host/apple/assets.mjs"));
  const receipt = JSON.parse(readFileSync(resolve(build.path, "Contents/Resources/receipt.json"), "utf8"));
  const compat = receipt.build?.compat;
  if (!compat) throw new Error("The app is missing its Exact build receipt.");

  mkdirSync(dist, { recursive: true });
  const staging = mkdtempSync(resolve(dist, ".release-"));
  try {
    const volume = resolve(staging, "volume");
    const app = resolve(volume, basename(build.path));
    const image = resolve(staging, dmgFilename);
    const appcastDir = resolve(staging, "appcast");
    const zipPath = resolve(appcastDir, zipFilename);
    const appcastPath = resolve(staging, sparkle.appcastName);
    mkdirSync(volume);
    mkdirSync(appcastDir);

    run(["ditto", build.path, app]);
    signRelease(app, { compat, manifest, identity, id: manifest.app.id, scratch: staging });
    run(["codesign", "--verify", "--deep", "--strict", app]);
    symlinkSync("/Applications", resolve(volume, "Applications"));
    run(["hdiutil", "create", "-volname", manifest.app.name, "-srcfolder", volume, "-format", "UDZO", "-quiet", image]);
    run(["codesign", "--sign", identity, "--timestamp", image]);
    run(["asc", "notarization", "submit", "--file", image, "--wait"]);

    run(["xcrun", "stapler", "staple", image]);
    run(["xcrun", "stapler", "validate", image]);
    run(["codesign", "--verify", "--strict", image]);
    run(["spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", image]);

    // The notarization ticket covers the signed app bundle inside the DMG as well.
    run(["xcrun", "stapler", "staple", app]);
    run(["xcrun", "stapler", "validate", app]);
    run(["spctl", "--assess", "--type", "execute", "--verbose=2", app]);

    run(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", app, zipPath]);
    if (notes) {
      copyFileSync(notes, resolve(appcastDir, `${baseName}${extname(notes).toLowerCase()}`));
    }
    const downloadUrlPrefix = `${sparkle.releasesBase}/download/${tag}/`;
    const releasePageUrl = `${sparkle.releasesBase}/tag/${tag}`;
    run([
      sparkleTool("generate_appcast"),
      ...(sparkle.edKeyFile ? ["--ed-key-file", sparkle.edKeyFile] : ["--account", sparkle.account]),
      "--download-url-prefix", downloadUrlPrefix,
      "--link", releasePageUrl,
      "--full-release-notes-url", releasePageUrl,
      ...(notes ? ["--embed-release-notes"] : []),
      "-o", appcastPath,
      appcastDir,
    ]);
    verifyAppcast(appcastPath, {
      downloadUrl: `${downloadUrlPrefix}${zipFilename}`,
      version,
      buildNumber,
    });

    linkSync(image, dmgOutput);
    linkSync(zipPath, zipOutput);
    rmSync(appcastOutput, { force: true });
    linkSync(appcastPath, appcastOutput);
  } catch (error) {
    console.error(`Release files are in ${staging}.`);
    throw error;
  }
  rmSync(staging, { recursive: true });
  console.log(dmgOutput);
  console.log(zipOutput);
  console.log(appcastOutput);
}

try {
  await release();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
