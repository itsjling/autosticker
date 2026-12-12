import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(root, "app.json"), "utf8"));
const [version, buildNumber, ...extraArgs] = process.argv.slice(2);

function run(args, { env = process.env, capture = false } = {}) {
  const result = Bun.spawnSync(args, {
    cwd: root, env, stdin: "inherit", stdout: capture ? "pipe" : "inherit", stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    if (capture) process.stderr.write(result.stdout);
    throw new Error(`${args[0]} ${args[1]} exited with status ${result.exitCode}.`);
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

async function release() {
  if (process.platform !== "darwin") throw new Error("Run the release script on macOS.");
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !/^[1-9]\d*$/.test(buildNumber ?? "") || extraArgs.length) {
    throw new Error("Usage: bun run release:mac 0.1.0 1");
  }
  if (!Bun.which("asc")) throw new Error("Install asc and sign in with an App Store Connect API key.");
  const identity = developerIdentity();
  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const dist = resolve(root, "target", "dist");
  const filename = `${manifest.app.name}-${version}-${buildNumber}-${arch}.dmg`;
  const output = resolve(dist, filename);
  if (existsSync(output)) throw new Error(`A release already exists at ${output}. Use a new build number.`);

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
    const image = resolve(staging, filename);
    mkdirSync(volume);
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
    linkSync(image, output);
  } catch (error) {
    console.error(`Release files are in ${staging}.`);
    throw error;
  }
  rmSync(staging, { recursive: true });
  console.log(output);
}

try {
  await release();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
