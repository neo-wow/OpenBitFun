/**
 * What `.upstream-base` means, in one place.
 *
 * Records the upstream commit this fork's own commits sit on — the point
 * `git rebase --onto <target> <base>` replays from.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** First non-comment line of the base file, or null when there is no file. */
export function readBase(file) {
  if (!existsSync(file)) return null;
  const line = readFileSync(file, "utf8")
    .split("\n")
    .map((row) => row.trim())
    .find((row) => row && !row.startsWith("#"));
  return line ?? null;
}

function describe(git, sha) {
  try {
    return `${git(["describe", "--tags", "--abbrev=0", sha])} (nearest)`;
  } catch {
    return "untagged";
  }
}

/** Write the file in the one format every caller agrees on. Returns the SHA. */
export function writeBase(file, git, ref) {
  const sha = git(["rev-parse", `${ref}^{commit}`]);
  writeFileSync(
    file,
    `# Upstream commit this fork is based on. Keep your work committed on top of it.\n${sha}\n# ${describe(git, sha)}\n`,
  );
  return sha;
}

/**
 * The upstream commit the fork sits on: `merge-base HEAD upstream`.
 * Null when HEAD is itself an upstream commit or shares no history.
 */
export function baseOf(git, upstream) {
  let base;
  try {
    base = git(["merge-base", "HEAD", upstream]);
  } catch {
    return null;
  }
  if (!base) return null;
  return base === git(["rev-parse", "HEAD"]) ? null : base;
}

/** True when `base` is part of the target's history. */
export function baseIsUpstream(git, base, target) {
  try {
    git(["merge-base", "--is-ancestor", base, target]);
    return true;
  } catch {
    return false;
  }
}

/** How many of our commits sit above the base. Zero is the dangerous number. */
export function commitsAbove(git, base) {
  return Number(git(["rev-list", "--count", `${base}..HEAD`]));
}
