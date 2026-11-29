#!/usr/bin/env node
/**
 * Build OpenBitFun web + Rust desktop binary (no Xcode / actool needed) and
 * atomically install into /Applications/OpenBitFun.app without quitting a
 * running instance.
 *
 * Usage:
 *   pnpm run build:install
 *   pnpm run build:install -- --no-install
 *   pnpm run build:install -- --dry-run
 *
 * Exit codes:
 *   0  built (and installed)
 *   1  build failed
 *   2  build succeeded but install failed — the old app is untouched
 *   3  not macOS, or expected artifacts / base app bundle missing
 */
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.BUILD_INSTALL_ROOT
  ? process.env.BUILD_INSTALL_ROOT
  : join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const INSTALL_ROOT = "/Applications";
export const APP_NAME = "OpenBitFun";
const LOG_FILE = join(root, ".build-install.log");
const EXIT = { ok: 0, build: 1, install: 2, platform: 3 };

function fail(message, hint, code) {
  console.error(`\nbuild-install: ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(code);
}

export function plistVersion(xml) {
  return (
    xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? null
  );
}

function plistValue(bundle, key) {
  const plist = join(bundle, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  const match = readFileSync(plist, "utf8").match(
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`),
  );
  return match ? match[1] : null;
}

function setPlistVersion(bundle, version) {
  const plist = join(bundle, "Contents", "Info.plist");
  if (!existsSync(plist) || !version) return;
  const xml = readFileSync(plist, "utf8");
  const updated = xml.replace(
    /(<key>CFBundleShortVersionString<\/key>\s*<string>)([^<]*)(<\/string>)/,
    `$1${version}$3`,
  );
  if (updated !== xml) writeFileSync(plist, updated, "utf8");
}

function repoVersion() {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

function buildEnv() {
  const extraPaths = [
    join(process.env.HOME ?? "", ".cargo", "bin"),
    join(process.env.HOME ?? "", ".cherrystudio", "bin"),
  ].filter((p) => p && existsSync(p));
  const mergedPath = [...extraPaths, process.env.PATH ?? ""].filter(Boolean).join(":");
  return {
    ...process.env,
    PATH: mergedPath,
    CARGO_TERM_COLOR: "never",
    // npm 12+ rejects project-scoped --allow-scripts in dsh-profile `npm ci`;
    // the overlay bundle preserves existing resources unless opted in.
    OPENBITFUN_SKIP_DSH_PROFILE: process.env.OPENBITFUN_SKIP_DSH_PROFILE ?? "1",
  };
}

function runStreaming(command, args, logBuf) {
  return new Promise((resolve) => {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    const child = spawn(command, args, { cwd: root, env: buildEnv() });
    const tee = (stream, out) => {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        logBuf.push(chunk);
        out.write(chunk);
      });
    };
    tee(child.stdout, process.stdout);
    tee(child.stderr, process.stderr);
    child.on("error", (error) => {
      logBuf.push(String(error));
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export function isRunning(output, installPath) {
  const needle = installPath.endsWith("/") ? installPath : `${installPath}/`;
  return output.split("\n").some((line) => line.includes(needle));
}

export async function runningFrom(installPath) {
  return new Promise((resolve) => {
    const child = spawn("ps", ["-axo", "command="], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", () => resolve(isRunning(out, installPath)));
    child.on("error", () => resolve(false));
  });
}

function installOverlayBundle({ targetApp, builtBinary, builtDist, version }) {
  const staging = join(INSTALL_ROOT, `.${APP_NAME}.app.staging`);
  const previous = join(INSTALL_ROOT, `.${APP_NAME}.app.previous`);

  rmSync(staging, { recursive: true, force: true });
  rmSync(previous, { recursive: true, force: true });

  // Copy existing .app skeleton (icons/Info.plist/helpers) using ditto to
  // preserve bundle metadata, then overlay freshly built binary + frontend dist.
  execFileSync("ditto", [targetApp, staging], { stdio: "inherit" });

  const destBinary = join(staging, "Contents", "MacOS", "openbitfun-desktop");
  copyFileSync(builtBinary, destBinary);
  chmodSync(destBinary, 0o755);

  const destDist = join(staging, "Contents", "Resources", "frontend", "dist");
  rmSync(destDist, { recursive: true, force: true });
  cpSync(builtDist, destDist, { recursive: true, verbatimSymlinks: true });

  if (version) setPlistVersion(staging, version);

  // Ad-hoc sign so macOS Gatekeeper / local launch accepts the updated binary.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", staging], {
    stdio: "inherit",
  });

  renameSync(targetApp, previous);
  try {
    renameSync(staging, targetApp);
  } catch (error) {
    renameSync(previous, targetApp);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
  return { target: targetApp };
}

export async function main(argv = process.argv.slice(2)) {
  const install = !argv.includes("--no-install");
  const dryRun = argv.includes("--dry-run");

  if (process.platform !== "darwin") {
    fail("only macOS bundles are supported here", null, EXIT.platform);
  }

  const targetApp = join(INSTALL_ROOT, `${APP_NAME}.app`);
  const builtBinary = join(root, "target", "release", "openbitfun-desktop");
  const builtDist = join(root, "dist");

  if (dryRun) {
    console.log("would build: OPENBITFUN_SKIP_DSH_PROFILE=1 pnpm run desktop:build:exe");
    console.log(`binary:      ${builtBinary}`);
    console.log(`frontend:    ${builtDist}`);
    if (install) console.log(`would overlay-install → ${targetApp} (without quitting running app)`);
    process.exit(EXIT.ok);
  }

  if (install && !existsSync(targetApp)) {
    fail(
      `base bundle ${targetApp} not found`,
      "install an official OpenBitFun.app once into /Applications before running overlay build:install",
      EXIT.platform,
    );
  }

  const logBuf = [];
  console.log("── desktop:build:exe (frontend:build-all + Rust release --no-bundle) ──");
  const rustCode = await runStreaming("pnpm", ["run", "desktop:build:exe"], logBuf);
  writeFileSync(LOG_FILE, logBuf.join(""));
  if (rustCode !== 0) {
    fail(`desktop:build:exe failed (exit ${rustCode})`, `see ${LOG_FILE}`, EXIT.build);
  }

  if (!existsSync(builtBinary) || !existsSync(builtDist)) {
    fail(
      "build reported success but expected artifacts are missing",
      `binary=${existsSync(builtBinary)} dist=${existsSync(builtDist)}`,
      EXIT.platform,
    );
  }

  const version = repoVersion() ?? plistValue(targetApp, "CFBundleShortVersionString") ?? "unknown";
  console.log(`\nbuilt ${APP_NAME} binary + dist (version ${version})`);

  if (!install) {
    console.log(`artifacts left at ${builtBinary} and ${builtDist}`);
    process.exit(EXIT.ok);
  }

  const wasRunning = await runningFrom(targetApp);
  try {
    installOverlayBundle({ targetApp, builtBinary, builtDist, version });
  } catch (error) {
    fail(
      `install failed: ${error.message}`,
      "the old /Applications/OpenBitFun.app is untouched",
      EXIT.install,
    );
  }

  const installedVersion = plistValue(targetApp, "CFBundleShortVersionString");
  if (version !== "unknown" && installedVersion !== version) {
    fail(
      `installed version is ${installedVersion}, expected ${version}`,
      "check /Applications/OpenBitFun.app by hand",
      EXIT.install,
    );
  }

  console.log(`installed → ${targetApp}  (version ${installedVersion ?? version})`);
  if (wasRunning) {
    console.log("OpenBitFun 当时正在运行——磁盘上是新版，内存里还是旧版，退出后重开即生效。");
  }
  process.exit(EXIT.ok);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) await main();
