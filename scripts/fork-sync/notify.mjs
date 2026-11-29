#!/usr/bin/env node
/**
 * Best-effort notification for scheduled sync/build runs (PushPlus + macOS).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG_FILE = join(root, "notify.config.json");
const PUSHPLUS_ENDPOINT = "https://www.pushplus.plus/send";
const MAX_CONTENT = 4000;
const PLACEHOLDER_RE = /^(x+|\s*|your[-_ ]?token|changeme|todo)$/i;

export function readConfig(parsed, env = process.env) {
  const notify = parsed?.notify ?? {};
  const clean = (value) => {
    const text = String(value ?? "").trim();
    return PLACEHOLDER_RE.test(text) ? "" : text;
  };
  return {
    pushplus: clean(env.PUSHPLUS_TOKEN) || clean(notify.pushplus),
    macos: notify.macos !== false,
    quietNoChange: notify.quietNoChange !== false,
    source: "file",
  };
}

export function loadNotifyConfig(override) {
  const defaults = { macos: true, quietNoChange: true };
  if (override !== undefined) {
    if (typeof override === "object") return readConfig(override);
    try {
      return readConfig(JSON.parse(override));
    } catch (error) {
      console.error(`notify: 配置不是合法 JSON（${error.message}），跳过推送`);
      return { ...defaults, pushplus: "", source: "broken" };
    }
  }
  if (!existsSync(CONFIG_FILE)) {
    return {
      ...defaults,
      pushplus: String(process.env.PUSHPLUS_TOKEN ?? "").trim(),
      source: "none",
    };
  }
  try {
    return loadNotifyConfig(readFileSync(CONFIG_FILE, "utf8"));
  } catch (error) {
    console.error(`notify: 读不了 ${CONFIG_FILE}（${error.message}），跳过推送`);
    return { ...defaults, pushplus: "", source: "broken" };
  }
}

export function truncate(text, limit = MAX_CONTENT) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 40) / 2);
  const dropped = text.length - half * 2;
  return `${text.slice(0, half)}\n\n… 省略 ${dropped} 字符 …\n\n${text.slice(-half)}`;
}

async function sendPushPlus(token, title, content) {
  const response = await fetch(PUSHPLUS_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token,
      title,
      template: "txt",
      content: truncate(content),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json().catch(() => ({}));
  if (body?.code !== undefined && body.code !== 200) {
    throw new Error(`PushPlus code ${body.code}: ${body.msg ?? "无说明"}`);
  }
  return true;
}

function escapeAppleScript(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function sendMacNotification(title, body) {
  const line = body.split("\n").filter(Boolean).slice(0, 3).join(" ").slice(0, 220);
  const script =
    `display notification "${escapeAppleScript(line)}" ` +
    `with title "${escapeAppleScript(title)}"`;
  execFileSync("osascript", ["-e", script], { stdio: "ignore", timeout: 10_000 });
  return true;
}

export async function notify({ title, body }, config = loadNotifyConfig()) {
  const result = { pushplus: "skipped", macos: "skipped" };
  if (config.pushplus) {
    try {
      await sendPushPlus(config.pushplus, title, body);
      result.pushplus = "sent";
    } catch (error) {
      result.pushplus = `failed: ${error.message}`;
    }
  } else {
    result.pushplus = "no-token";
  }
  if (config.macos && process.platform === "darwin") {
    try {
      sendMacNotification(title, body);
      result.macos = "sent";
    } catch (error) {
      result.macos = `failed: ${error.message}`;
    }
  }
  return result;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const config = loadNotifyConfig();
  const title = arg("--title") ?? "OpenBitFun 通知测试";
  const body =
    arg("--body") ??
    `这是一条测试消息。\n时间：${new Date().toLocaleString("zh-CN")}`;
  if (!config.pushplus && !config.macos) {
    console.error("notify: 没有任何可用通道");
    process.exit(1);
  }
  const result = await notify({ title, body }, config);
  console.log(`pushplus: ${result.pushplus}`);
  console.log(`macos:    ${result.macos}`);
  process.exit(result.pushplus === "sent" || result.macos === "sent" ? 0 : 1);
}
