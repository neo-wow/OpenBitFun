#!/usr/bin/env node
/**
 * Make sure the proxy the nightly job depends on is up — and put the machine
 * back the way it was afterwards.
 *
 * Adapted from monocode-dsh/scripts/vpn.mjs.
 */
import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root =
  process.env.VPN_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LEASE_FILE = join(root, ".vpn-lease.json");

const APP = { name: "超实惠加速", bundle: "/Applications/超实惠加速.app", id: "com.chaoshihui" };
const DEFAULT_PROXY = { host: "127.0.0.1", port: 7892 };
const CLIENT_LAUNCH_TIMEOUT_MS = Number(process.env.VPN_LAUNCH_TIMEOUT_MS ?? 45_000);
const CLIENT_QUIT_TIMEOUT_MS = Number(process.env.VPN_QUIT_TIMEOUT_MS ?? 8_000);

const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check");
const release = argv.includes("--release");

function portUp({ host, port }, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (up) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function systemProxy() {
  try {
    const dump = execFileSync("scutil", ["--proxy"], { encoding: "utf8" });
    const host = dump.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1] ?? DEFAULT_PROXY.host;
    const port = Number(dump.match(/HTTPSPort\s*:\s*(\d+)/)?.[1] ?? DEFAULT_PROXY.port);
    return { host, port };
  } catch {
    return { ...DEFAULT_PROXY };
  }
}

const CLIENT_BIN = `${APP.bundle}/Contents/MacOS/${APP.name}`;

function clientRunning() {
  try {
    const out = execFileSync("pgrep", ["-x", "-f", `^${CLIENT_BIN}$`], { encoding: "utf8" });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function autoRunEnabled() {
  try {
    const raw = execFileSync("defaults", ["read", APP.id, "flutter.config"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /"autoRun"\s*:\s*true/.test(raw);
  } catch {
    return null;
  }
}

function launchClient() {
  try {
    execFileSync("open", ["-b", APP.id], { stdio: "ignore" });
    return true;
  } catch {
    try {
      execFileSync("open", ["-a", APP.bundle], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
}

async function quitClient() {
  try {
    execFileSync("osascript", ["-e", `quit app "${APP.name}"`], { stdio: "ignore" });
  } catch {
    // Fall through to wait + exact-path pkill.
  }
  const deadline = Date.now() + CLIENT_QUIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!clientRunning()) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  try {
    execFileSync("pkill", ["-x", "-f", `^${CLIENT_BIN}$`], { stdio: "ignore" });
  } catch {
    return false;
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  return !clientRunning();
}

async function waitUp(proxy, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portUp(proxy)) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

function readLease() {
  if (!existsSync(LEASE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(LEASE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writeLease(lease) {
  writeFileSync(LEASE_FILE, JSON.stringify(lease, null, 2) + "\n");
}

function clearLease() {
  rmSync(LEASE_FILE, { force: true });
}

const proxy = systemProxy();
const where = `${proxy.host}:${proxy.port} 的代理`;
const up = await portUp(proxy);

if (release) {
  const lease = readLease();
  clearLease();
  if (!lease?.startedByUs) {
    console.log("vpn: 本次没有由脚本启动 VPN，无需关闭");
    process.exit(0);
  }
  if (!clientRunning()) {
    console.log("vpn: VPN 已不在运行");
    process.exit(0);
  }
  console.log(`vpn: 关闭本次启动的 ${APP.name}…`);
  if (await quitClient()) {
    console.log("vpn: 已退出");
    process.exit(0);
  }
  console.error(`vpn: 无法退出 ${APP.name}，请手动关闭`);
  process.exit(3);
}

if (checkOnly) {
  if (up) console.log(`vpn: ${where}已就绪`);
  else if (clientRunning()) {
    const autoRun = autoRunEnabled();
    console.log(
      `vpn: ${APP.name} 在运行但代理没开` +
        (autoRun === false ? "（设置里「自动连接」是关的）" : ""),
    );
  } else {
    console.log(`vpn: ${APP.name} 没有运行，${where}没有监听`);
  }
  process.exit(up ? 0 : 1);
}

if (up) {
  console.log(`vpn: ${where}已就绪`);
  process.exit(0);
}

const wasRunning = clientRunning();
if (wasRunning) {
  const autoRun = autoRunEnabled();
  console.log(`vpn: ${APP.name} 在运行但代理没开，尝试连接…`);
  if (autoRun === false) {
    console.error(
      "vpn: 设置里「自动连接」是关的，客户端启动了也不会连。请在 超实惠加速 → 设置 打开它，然后重试。",
    );
    process.exit(1);
  }
  await quitClient();
}

console.log(`vpn: ${where}没有监听，启动 ${APP.name}…`);
if (!launchClient()) {
  console.error(`vpn: 找不到 ${APP.bundle}，无法自动启动`);
  process.exit(2);
}
writeLease({ startedByUs: true, at: new Date().toISOString(), wasRunning });

if (await waitUp(proxy, CLIENT_LAUNCH_TIMEOUT_MS)) {
  console.log(`vpn: ${APP.name} 已启动，代理就绪`);
  process.exit(0);
}

const autoRun = autoRunEnabled();
console.error(
  `vpn: ${APP.name} 启动后 ${CLIENT_LAUNCH_TIMEOUT_MS / 1000}s 内代理仍未监听` +
    (autoRun === false
      ? "（设置里「自动连接」是关的，打开它再试）"
      : "（可能需要手动点一次连接，或订阅已过期）"),
);
process.exit(1);
