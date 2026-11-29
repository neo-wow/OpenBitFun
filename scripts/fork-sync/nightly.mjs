#!/usr/bin/env node
/**
 * One command for the nightly job: sync upstream, build, install, push, notify.
 *
 * Adapted from monocode-dsh/scripts/nightly.mjs with identical exit-code contract:
 *   0   installed an update (or local rebuild), or nothing to do
 *   2   wrong state (dirty tree for a build, base could not be recorded)
 *   3   `check:web` failed on a --finish / local-rebuild run
 *   4   a customization is missing (also checked on an empty run)
 *   5   network: the proxy is down or upstream could not be fetched
 *   10  rebase stopped on a conflict — resolve, then run with --finish
 *   11  build failed
 *   12  build succeeded but the install did not land
 *
 * Usage:
 *   pnpm run nightly                # sync → build → install → push → notify
 *   pnpm run nightly -- --finish    # after conflicts were resolved by hand
 *   pnpm run nightly -- --dry-run   # show the plan, touch nothing
 *   pnpm run nightly -- --no-notify
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME, INSTALL_ROOT, plistVersion, runningFrom } from "./build-install.mjs";
import { installSummary } from "./install-summary.mjs";
import { describePublish, publish } from "./publish.mjs";
import { loadNotifyConfig, notify } from "./notify.mjs";
import { baseOf, writeBase } from "./upstream-base.mjs";

const root =
  process.env.NIGHTLY_ROOT ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALLED_APP = process.env.NIGHTLY_INSTALLED_APP ?? join(INSTALL_ROOT, `${APP_NAME}.app`);
const BASE_FILE = join(root, ".upstream-base");
const INSTALLED_HEAD_FILE = join(root, ".installed-head");
const RUN_LOG = join(root, ".upstream-sync.log");
const FORK_SYNC_DIR = join(root, "scripts", "fork-sync");
const EXIT = {
  ok: 0,
  state: 2,
  checks: 3,
  customizations: 4,
  network: 5,
  conflict: 10,
  build: 11,
  install: 12,
};

const argv = process.argv.slice(2);
const finish = argv.includes("--finish");
const dryRun = argv.includes("--dry-run");
const noNotify = argv.includes("--no-notify");

function git(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function fail(message, hint, code = EXIT.conflict) {
  console.error(`\nnightly: ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(code);
}

function installedVersion() {
  const plist = join(INSTALLED_APP, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  return plistVersion(readFileSync(plist, "utf8"));
}

function headCommit() {
  try {
    return git(["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

function installedHead() {
  if (!existsSync(INSTALLED_HEAD_FILE)) return null;
  const line = readFileSync(INSTALLED_HEAD_FILE, "utf8")
    .split("\n")
    .map((row) => row.trim())
    .find((row) => row && !row.startsWith("#"));
  return line ?? null;
}

function recordInstalledHead(version) {
  const head = headCommit();
  if (!head) return null;
  try {
    writeFileSync(
      INSTALLED_HEAD_FILE,
      `# Commit that produced the build installed in ${INSTALLED_APP}.\n${head}\n# ${new Date().toISOString()}  ${APP_NAME} ${version}\n`,
    );
    console.log(`记录已安装提交 ${head.slice(0, 12)} → ${INSTALLED_HEAD_FILE}`);
  } catch (error) {
    console.error(`installed-head: 写入失败（${error.message}）；app 已安装，下次会重新构建`);
  }
  return head;
}

function upstreamRef() {
  return process.env.NIGHTLY_UPSTREAM_REF ?? "upstream/main";
}

function newUpstreamCommits() {
  return Number(git(["rev-list", "--count", `HEAD..${upstreamRef()}`]));
}

function upstreamTag() {
  try {
    return git(["describe", "--tags", "--abbrev=0", "--match", "v*", upstreamRef()]);
  } catch {
    return null;
  }
}

function snapshot() {
  return {
    fromVersion: installedVersion(),
    upstreamTag: upstreamTag(),
  };
}

function plan() {
  if (installedVersion() === null) {
    return { action: "run", sync: true, why: `${APP_NAME}.app 还没安装，首次安装` };
  }
  const ahead = newUpstreamCommits();
  if (ahead > 0) {
    return {
      action: "run",
      sync: true,
      why: `upstream/main 有 ${ahead} 个提交本地还没有`,
    };
  }
  const head = headCommit();
  if (!head) {
    return { action: "skip", sync: false, why: "读不到 HEAD，不构建" };
  }
  const installed = installedHead();
  if (!installed) {
    return {
      action: "run",
      sync: false,
      why: "还没有记录已安装的提交（构建一次以建立对应关系）",
    };
  }
  if (installed !== head) {
    return {
      action: "run",
      sync: false,
      why: `已安装的构建不是当前 HEAD（${installed.slice(0, 7)} → ${head.slice(0, 7)}）`,
    };
  }
  return {
    action: "skip",
    sync: false,
    why: "上游没有新提交，且已安装的就是当前 HEAD",
  };
}

function rebaseInProgress() {
  return (
    existsSync(join(root, ".git", "rebase-merge")) ||
    existsSync(join(root, ".git", "rebase-apply"))
  );
}

function conflictedFiles() {
  const out = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  return out ? out.split("\n").filter(Boolean) : [];
}

function readBase() {
  if (!existsSync(BASE_FILE)) return null;
  const line = readFileSync(BASE_FILE, "utf8")
    .split("\n")
    .map((row) => row.trim())
    .find((row) => row && !row.startsWith("#"));
  return line ?? null;
}

function recordBase(ref) {
  if (!ref) {
    fail(
      "HEAD 里没有上游提交，无法记录基线",
      "分支上的定制提交已经不在 HEAD 里了——先 git reflog 找回，再跑 --finish",
      EXIT.state,
    );
  }
  return writeBase(BASE_FILE, git, ref);
}

function run(command, args) {
  return new Promise((resolve) => {
    const tail = [];
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "0" },
    });
    const keep = (chunk) => {
      tail.push(chunk);
      if (tail.length > 400) tail.shift();
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        process.stdout.write(chunk);
        keep(chunk);
      });
    }
    child.on("error", (error) => resolve({ code: 1, tail: String(error) }));
    child.on("close", (code) => resolve({ code: code ?? 1, tail: tail.join("") }));
  });
}

function tailLines(text, n = 18) {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-n)
    .join("\n");
}

function lastLine(text) {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? ""
  );
}

function treeIsClean() {
  try {
    return git(["status", "--porcelain"]).trim() === "";
  } catch {
    return false;
  }
}

function verifyCustomizations() {
  const script = join(FORK_SYNC_DIR, "verify-customizations.mjs");
  if (!existsSync(script)) {
    return { ok: false, output: `${script} 不存在` };
  }
  try {
    const output = execFileSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output };
  } catch (error) {
    return {
      ok: false,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim(),
    };
  }
}

async function runOwnChecks() {
  if (!treeIsClean()) {
    console.error("\n工作区有未提交改动，本次不构建：");
    console.error(
      git(["status", "--porcelain"])
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    );
    console.error("  构建物必须对应一个提交；先提交或 stash。");
    process.exit(EXIT.state);
  }

  console.log("\n── checks ────────────────────────────────────────────");
  const checked = await run("pnpm", ["run", "--silent", "check:web"]);
  if (checked.code !== 0) {
    log(`check:web exit ${checked.code}\n${tailLines(checked.tail, 40)}`);
    console.log(`\ncheck:web 没过（退出码 ${checked.code}）；本次不构建、不安装、不推送。`);
    process.exit(EXIT.checks);
  }

  const verified = verifyCustomizations();
  if (!verified.ok) {
    console.log("\n定制自检没过；本次不构建、不安装、不推送。\n");
    console.log(verified.output);
    log(`customizations failed\n${tailLines(verified.output, 40)}`);
    process.exit(EXIT.customizations);
  }
  console.log(verified.output.trim());
  console.log("check:web 与定制自检通过。");
}

function log(text) {
  try {
    appendFileSync(RUN_LOG, `${new Date().toISOString()}  nightly\n${text}\n\n`);
  } catch {
    // Non-fatal.
  }
}

async function tell(title, body) {
  if (noNotify) {
    console.log(`\n(notify suppressed) ${title}`);
    return;
  }
  const result = await notify({ title, body });
  console.log(`\nnotify  pushplus=${result.pushplus}  macos=${result.macos}`);
}

const config = loadNotifyConfig();
const before = readBase();

function finishBlocker() {
  if (!finish) return null;
  if (rebaseInProgress()) return "rebase 还在进行，先 git rebase --continue";
  const conflicts = conflictedFiles();
  if (conflicts.length > 0) return `还有 ${conflicts.length} 个未解决冲突：${conflicts.join(", ")}`;
  return null;
}

if (dryRun) {
  let current;
  try {
    current = plan();
  } catch {
    current = { action: "run", sync: true, why: `${upstreamRef()} 尚未 fetch` };
  }
  console.log(`installed:   ${installedVersion() ?? "(not installed)"}`);
  console.log(`installed-at:${installedHead()?.slice(0, 12) ?? "(no record)"}`);
  console.log(`base:        ${before?.slice(0, 12) ?? "(none recorded)"}`);
  console.log(`upstream:    ${upstreamRef()}`);
  console.log(`plan:        ${current.action} — ${current.why}`);
  const wouldRun =
    current.action === "skip"
      ? "定制自检（不构建、不安装）"
      : finish
        ? "check:web → 定制自检 → 记录基线 → build → install → push"
        : current.sync
          ? "sync-upstream --auto → build → install → push"
          : "check:web → 定制自检 → build → install → push";
  console.log(`would run:   ${wouldRun}`);
  console.log(
    `notify:      pushplus=${config.pushplus ? "configured" : "no-token"} macos=${config.macos} (only on a successful install)`,
  );
  const blocker = finishBlocker();
  console.log(`--finish:    ${blocker ? `会被拒绝 — ${blocker}` : finish ? "可以走" : "未使用"}`);
  process.exit(EXIT.ok);
}

console.log("── vpn ───────────────────────────────────────────────");
const vpn =
  process.env.NIGHTLY_SKIP_VPN === "1"
    ? { code: 0, tail: "" }
    : await run(process.execPath, [join(FORK_SYNC_DIR, "vpn.mjs"), "--ensure"]);

function releaseVpn() {
  if (process.env.NIGHTLY_SKIP_VPN === "1") return;
  try {
    const out = execFileSync(
      process.execPath,
      [join(FORK_SYNC_DIR, "vpn.mjs"), "--release"],
      { encoding: "utf8" },
    );
    for (const line of out.trim().split("\n")) if (line) console.log(line);
  } catch (error) {
    const detail = String(error.stdout ?? error.message ?? "").trim();
    console.error(`vpn: 关闭失败${detail ? `：${detail}` : ""}`);
  }
}
process.on("exit", releaseVpn);

if (vpn.code !== 0) {
  console.log(`\n代理不可用（vpn.mjs 退出码 ${vpn.code}）；本次没有同步、没有构建、没有改动。`);
  log(`vpn exit ${vpn.code}\n${tailLines(vpn.tail, 20)}`);
  process.exit(EXIT.network);
}

if (!finish) {
  console.log("\nfetching upstream…");
  const fetched = await run("git", ["fetch", "upstream", "--tags", "--prune"]);
  if (fetched.code !== 0) {
    console.log("\nfetch 失败；本次没有同步、没有构建、没有改动。");
    log(`fetch exit ${fetched.code}\n${tailLines(fetched.tail, 20)}`);
    process.exit(EXIT.network);
  }
}

const current = plan();
if (current.action === "skip" && !finish) {
  console.log("── sync ──────────────────────────────────────────────");
  console.log(`不需要构建（${current.why}），本次不安装、不推送、不通知。`);
  const verified = verifyCustomizations();
  if (!verified.ok) {
    console.log("\n定制自检没过；本次没有改动任何东西。\n");
    console.log(verified.output);
    log(`customizations failed on an empty run\n${tailLines(verified.output, 40)}`);
    process.exit(EXIT.customizations);
  }
  console.log(`定制自检：${lastLine(verified.output)}`);
  process.exit(EXIT.ok);
}

const snap = snapshot();
console.log(`\n上游最新：${snap.upstreamTag ?? "无版本标签"}，本地 ${snap.fromVersion ?? "未安装"}。`);

if (finish) {
  const blocker = finishBlocker();
  if (blocker) fail(`不能构建：${blocker}`, "解完冲突再跑 --finish");
  console.log("\n--finish: skipping the sync, the rebase is already resolved\n");
  await runOwnChecks();
  const recorded = recordBase(baseOf(git, upstreamRef()));
  console.log(`recorded base ${recorded.slice(0, 12)} → .upstream-base\n`);
} else if (current.sync) {
  console.log("\n── sync ──────────────────────────────────────────────");
  console.log(`同步理由：${current.why}`);
  const sync = await run(process.execPath, [join(FORK_SYNC_DIR, "sync-upstream.mjs"), "--auto"]);
  log(`sync exit ${sync.code}\n${tailLines(sync.tail, 40)}`);

  if (sync.code === 1) {
    console.log("\n──────────────────────────────────────────────────");
    console.log("rebase 停在冲突。解完（见 UPSTREAM.md 的「解冲突的规则」）后：");
    console.log("  node scripts/fork-sync/nightly.mjs --finish");
    console.log("──────────────────────────────────────────────────");
    process.exit(EXIT.conflict);
  }

  if (sync.code !== 0) {
    if (rebaseInProgress()) {
      console.log("\n上次的 rebase 还停在冲突里，没有重新同步。");
      console.log("解完冲突后运行：node scripts/fork-sync/nightly.mjs --finish");
      process.exit(EXIT.conflict);
    }
    console.log(`\nsync failed with exit ${sync.code}; not building.`);
    process.exit(sync.code);
  }
} else {
  console.log("\n── sync ──────────────────────────────────────────────");
  console.log(`不需要同步：${current.why}`);
  await runOwnChecks();
}

console.log("\n── build ─────────────────────────────────────────────");
const built = await run(process.execPath, [join(FORK_SYNC_DIR, "build-install.mjs")]);
if (built.code !== 0) {
  console.log(`\n构建或安装失败（退出码 ${built.code}）；/Applications 里的旧版本没有被动过。`);
  log(`build exit ${built.code}\n${tailLines(built.tail, 40)}`);
  process.exit(built.code === 2 ? EXIT.install : EXIT.build);
}

const version = installedVersion() ?? "unknown";
recordInstalledHead(version);

const wasRunning = await runningFrom(INSTALLED_APP);

console.log("\n── push ──────────────────────────────────────────────");
const pushed = publish({
  git: (args) => git(args),
  gitInherit: (args) => execFileSync("git", args, { cwd: root, stdio: "inherit" }),
});
console.log(describePublish(pushed));

console.log("\n── done ──────────────────────────────────────────────");
console.log(`已同步、已构建、已安装：${INSTALLED_APP}  ${version}`);
if (wasRunning) {
  console.log("OpenBitFun 当时正在运行——磁盘上是新版，内存里还是旧版，重启后生效。");
}
const note = installSummary(snap, {
  version,
  wasRunning,
  finish,
  localOnly: !finish && !current.sync,
});
if (pushed.pushed) note.body += `\n已推送 ${pushed.branch}`;
await tell(note.title, note.body);
log(`installed ${version}${wasRunning ? " (app was running)" : ""}`);
process.exit(EXIT.ok);
