/**
 * Short notification summary for OpenBitFun nightly sync/build.
 */
const bare = (tag) => (tag ? String(tag).replace(/^v/, "") : null);

export function installSummary(snap, { version, wasRunning, finish, localOnly }) {
  const from = snap.fromVersion ?? "未安装";
  const to = version ?? "unknown";
  const sameVersion = from === to;

  const title = localOnly
    ? sameVersion
      ? `OpenBitFun 已重新构建（${to}）`
      : `OpenBitFun 已更新到 ${to}`
    : sameVersion
      ? `OpenBitFun 已是最新（${to}）`
      : `OpenBitFun 已更新到 ${to}`;

  const status = localOnly
    ? "本地代码已安装（上游没有新提交）"
    : bare(snap.upstreamTag) === to
      ? "已是最新版本"
      : "已同步最新代码（上游尚未发版）";

  const lines = [
    `${sameVersion ? `${to}` : `${from} → ${to}`}，${status}。`,
    `已安装 /Applications/OpenBitFun.app（${to}）${finish ? "，冲突已解开" : ""}。`,
  ];

  if (wasRunning) lines.push("OpenBitFun 正在运行，需重启（Command+Q）后生效。");

  return { title, body: lines.join("\n") };
}
