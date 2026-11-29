/**
 * Publishing the result of a sync (`git push --force-with-lease`).
 */
export function publish({ git, gitInherit }) {
  let upstreamRef;
  try {
    upstreamRef = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  } catch {
    return { pushed: false, reason: "no-upstream" };
  }
  const parts = upstreamRef.split("/");
  const branch = parts.pop();
  const remote = parts.join("/");
  if (!remote || !branch) return { pushed: false, reason: "no-upstream" };

  try {
    gitInherit(["push", "--force-with-lease", remote, `HEAD:${branch}`]);
    return { pushed: true, remote, branch };
  } catch (error) {
    return {
      pushed: false,
      reason: "refused",
      remote,
      branch,
      detail: String(error?.stderr ?? error?.message ?? "").trim(),
    };
  }
}

export function describePublish(result) {
  if (result.pushed) return `已推送 ${result.branch} → ${result.remote}`;
  if (result.reason === "no-upstream") return "没有配置远程跟踪分支，未推送";
  const hint = `git push --force-with-lease ${result.remote ?? "<remote>"} HEAD:${result.branch ?? "<branch>"}`;
  return `未推送（${result.detail || "远程已变化或网络中断"}）\n  手动：${hint}`;
}
