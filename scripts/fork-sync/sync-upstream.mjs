#!/usr/bin/env node
/**
 * Pull upstream updates into this OpenBitFun fork via rebase.
 *
 * Usage:
 *   pnpm run sync-upstream                    # newest upstream/main
 *   pnpm run sync-upstream -- <ref>           # specific tag or commit
 *   pnpm run sync-upstream -- --check         # report behind count, touch nothing
 *   pnpm run sync-upstream -- --record-base   # record current merge-base
 *   pnpm run sync-upstream -- --auto          # fetch + rebase + checks + record (for nightly)
 *
 * Exit codes:
 *   0  nothing to do, or synced and verified
 *   1  rebase stopped on a conflict
 *   2  wrong starting state (dirty tree, rebase already in progress, bad base)
 *   3  `check:web` failed
 *   4  a customization did not survive (verify-customizations.mjs)
 *   5  upstream could not be fetched (network / proxy down)
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { baseIsUpstream, readBase, writeBase } from "./upstream-base.mjs";

const root =
  process.env.SYNC_UPSTREAM_ROOT ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const UPSTREAM_URL =
  process.env.UPSTREAM_URL ?? "https://github.com/GCWing/OpenBitFun.git";
const BASE_FILE = join(root, ".upstream-base");
const EXIT = { ok: 0, conflict: 1, state: 2, checks: 3, customizations: 4, network: 5 };

function run(args, options = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

function capture(args) {
  return run(args, { quiet: true }).trim();
}

function gitOk(args) {
  try {
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function fail(message, hint, code = EXIT.state) {
  console.error(`\nsync-upstream: ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(code);
}

function rebaseInProgress() {
  return (
    existsSync(join(root, ".git", "rebase-merge")) ||
    existsSync(join(root, ".git", "rebase-apply"))
  );
}

function ensureUpstream() {
  try {
    return capture(["remote", "get-url", "upstream"]);
  } catch {
    console.log(`adding upstream remote → ${UPSTREAM_URL}`);
    run(["remote", "add", "upstream", UPSTREAM_URL]);
    return UPSTREAM_URL;
  }
}

function requireCleanTree() {
  const dirty = capture(["status", "--porcelain"]);
  if (dirty) {
    console.error("\nsync-upstream: working tree is not clean\n");
    console.error(dirty.split("\n").map((line) => `  ${line}`).join("\n"));
    fail(
      "commit or stash before syncing",
      "a rebase would otherwise carry uncommitted work into the conflict",
    );
  }
}

function runChecks() {
  console.log("\nrunning pnpm run check:web…");
  try {
    execFileSync("pnpm", ["run", "check:web"], { cwd: root, stdio: "inherit" });
  } catch {
    fail("pnpm run check:web failed", "fix the errors before building or pushing", EXIT.checks);
  }
}

function verifyCustomizations() {
  console.log("\nrunning verify-customizations…");
  const script = join(root, "scripts", "fork-sync", "verify-customizations.mjs");
  try {
    execFileSync(process.execPath, [script], { cwd: root, stdio: "inherit" });
  } catch {
    fail("customization verification failed", "inspect missing customization above", EXIT.customizations);
  }
}

function recordBase(ref) {
  const sha = writeBase(BASE_FILE, capture, ref);
  console.log(`recorded base ${sha.slice(0, 12)} → .upstream-base`);
  return sha;
}

const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check");
const recordOnly = argv.includes("--record-base");
const auto = argv.includes("--auto");
const wanted = argv.find((arg) => !arg.startsWith("--"));

const upstreamUrl = ensureUpstream();
console.log(`upstream: ${upstreamUrl}`);

if (!recordOnly) {
  console.log("fetching upstream…");
  try {
    run(["fetch", "upstream", "--tags", "--prune"], { quiet: true });
  } catch (error) {
    const detail = String(error.stderr ?? error.message ?? "").trim();
    fail(
      `fetch failed: ${detail.split("\n").pop() ?? "unknown error"}`,
      "check the network/proxy, then run again",
      EXIT.network,
    );
  }
}

if (recordOnly) {
  const wantedBase = wanted ?? capture(["merge-base", "HEAD", "upstream/main"]);
  if (!baseIsUpstream(capture, wantedBase, "upstream/main")) {
    fail(
      `'${wantedBase}' 不在 upstream/main 的历史里`,
      "baseline is an upstream commit, not a fork one",
    );
  }
  recordBase(wantedBase);
  process.exit(0);
}

const base = readBase(BASE_FILE);
if (!base) {
  fail(
    "no upstream base recorded",
    "run once: pnpm run sync-upstream -- --record-base [<commit>]",
  );
}

const target = wanted ?? "upstream/main";
if (!gitOk(["rev-parse", "--verify", "--quiet", `${target}^{commit}`])) {
  fail(`unknown target '${target}'`, "expected a tag, a branch, or a commit");
}

if (rebaseInProgress()) {
  fail(
    "a rebase is already in progress",
    "finish it (git add <files> && GIT_EDITOR=true git rebase --continue)",
    EXIT.state,
  );
}

if (!baseIsUpstream(capture, base, "upstream/main")) {
  fail(
    `recorded base ${base.slice(0, 12)} 不在 upstream/main 的历史里`,
    "base 必须是上游提交。重记：pnpm run sync-upstream -- --record-base",
  );
}

if (capture(["rev-parse", `${base}^{commit}`]) === capture(["rev-parse", `${target}^{commit}`])) {
  console.log(`already on ${target}; 上游没有新提交`);
  if (auto) verifyCustomizations();
  process.exit(EXIT.ok);
}

if (gitOk(["merge-base", "--is-ancestor", target, "HEAD"])) {
  console.log(`\n${target} is already under HEAD; replaying would only re-drop commits.`);
  runChecks();
  if (auto) {
    verifyCustomizations();
    recordBase(target);
    console.log("\nverified and recorded. Nothing pushed.");
    process.exit(EXIT.ok);
  }
  console.log("\nrun again with --record-base to pin the new base.");
  process.exit(EXIT.ok);
}

const behind = Number(capture(["rev-list", "--count", `${base}..${target}`]));
const ourCommits = Number(capture(["rev-list", "--count", `${base}..HEAD`]));
console.log(`\nbase    ${base.slice(0, 12)}`);
console.log(`target  ${target.slice(0, 40)}  (${behind} upstream commits)`);
console.log(`ours    ${ourCommits} commit(s) to replay`);

if (checkOnly) {
  const log = capture(["log", "--oneline", "--no-merges", `${base}..${target}`])
    .split("\n")
    .slice(0, 15);
  console.log("\nupstream changes:");
  for (const line of log) if (line) console.log(`  ${line}`);
  if (behind > 15) console.log(`  … and ${behind - 15} more`);
  const ours = capture(["log", "--oneline", `${base}..HEAD`]).split("\n").slice(0, 15);
  console.log("\nour commits:");
  for (const line of ours) if (line) console.log(`  ${line}`);
  process.exit(0);
}

requireCleanTree();

if (!gitOk(["merge-base", "--is-ancestor", base, "HEAD"])) {
  fail(
    `recorded base ${base.slice(0, 12)} is not an ancestor of HEAD`,
    "re-record it: pnpm run sync-upstream -- --record-base",
  );
}

console.log(`\nrebasing onto ${target}…`);
try {
  execFileSync("git", ["rebase", "--onto", target, base], { cwd: root, stdio: "inherit" });
} catch {
  console.error("\nsync-upstream: rebase stopped on conflict (left in place; do NOT abort).");
  console.error("  1. See UPSTREAM.md「解冲突的规则」");
  console.error("  2. Resolve conflicts, git add <files>, GIT_EDITOR=true git rebase --continue");
  console.error("  3. Run: node scripts/fork-sync/nightly.mjs --finish");
  process.exit(EXIT.conflict);
}

runChecks();
verifyCustomizations();
if (auto) {
  recordBase(target);
}
console.log(`\nrebased ${behind} upstream commit(s) cleanly.`);
process.exit(EXIT.ok);
