# 跟上游的关系（OpenBitFun Fork）

本仓库是 [GCWing/OpenBitFun](https://github.com/GCWing/OpenBitFun) 的定制分支。
上游历史是真实祖先，我们的改动叠在上面的独立提交中——拉上游更新走 `rebase`，不走补丁重放。

```bash
git remote -v          # origin   → neo-wow/OpenBitFun
                       # upstream → https://github.com/GCWing/OpenBitFun.git
cat .upstream-base     # 本分支切自哪个上游提交
```

> 这份文档也是自动化定时任务（`pnpm run nightly`）解冲突的操作规范——措辞必须具体可执行。

---

## 日常命令

```bash
pnpm run sync-upstream -- --check     # 只读：查看落后多少上游提交
pnpm run verify-customizations        # 只读：机械自检全部定制项
pnpm run build:install                # 构建前端 + Rust 二进制并原子覆写 /Applications/OpenBitFun.app（不退出运行中进程）
pnpm run nightly                      # 定时任务全流程：代理 → fetch → rebase → 自检 → 构建安装 → --force-with-lease 推送 → 通知
pnpm run nightly -- --finish          # 人工/模型解完冲突后收尾构建、安装与推送
pnpm run nightly -- --dry-run         # 只打印计划，不改任何文件
```

## 退出码契约（与 `monocode-dsh` 一致）

| 码 | 含义 | 该怎么做 |
|---|---|---|
| `0` | 空跑（输出含 `上游没有新提交`）或同步+构建+安装完成 | 结束 |
| `2` | 状态不对（工作区脏 / 基线异常） | 停下核查 |
| `3` | `check:web` 没过 | 停下看错误 |
| `4` | 某项定制在 `verify-customizations` 丢失 | 停下恢复定制 |
| `5` | 代理不可用或 `git fetch` 失败 | 检查 VPN 再试 |
| `10` | rebase 停在冲突（或上次 rebase 未结束） | 按下方「解冲突的规则」处理后跑 `node scripts/fork-sync/nightly.mjs --finish` |
| `11` | 构建失败（前端或 Rust 编译失败） | 查看 `.build-install.log` |
| `12` | 构建成功但安装未落地 | 检查 `/Applications/OpenBitFun.app` |

---

## 定制清单（`verify-customizations.mjs` 机械守护）

1. **应用级快捷键 + 三语言文案**（`1e4f8a512`）：`panel.focusFiles`（Cmd+E）、`terminal.new`（Cmd+J）、`context.new`（Cmd+T），覆盖 `shortcuts.ts`、`useGlobalSceneShortcuts.ts`、`AppLayout.tsx`、`FilesPanel.tsx` 及 `zh-CN / en-US / zh-TW` 的 `settings.json`。
2. **文件树 Git 状态着色**（`1e4f8a512`）：`fileGitStatus.ts`、`useWorkspaceGitStatus.ts`、`FileExplorer.tsx`、`FileExplorer.scss`、`tools/file-system/types/index.ts` 及对应单测。
3. **文件树 Git 状态轮询层修复**（`8d750157b`）：`GitStateManager.ts` 中的 `hasStatusSubscriber` 显式检测 `layers?.includes('status')` 并在本地仓刷新 `['basic', 'status']`。
4. **外置 `memories_root_dir` 与 `memories_baseline_git_dir`**（`path_manager.rs`）：支持 `OPENBITFUN_MEMORIES_ROOT` 与 `config/memories-root.txt` 指针文件（隔离 `OPENBITFUN_HOME` dev 环境）。
5. **外置 baseline git-dir 防删父仓 `.git`**（`memory_workspace.rs` + `workspace.rs`）：`*_at` API 采用 bare gitdir + `set_workdir(root, false)`，绝不在 `memories_root_dir()` 内建/删 `.git`。
6. **`read_path.rs` 近期 `ad_hoc/notes/` 空窗期补位与规则优先级**（`read_path.rs`）：`build_memory_read_path_reminder()` 读取 `memory_summary.md` 时顺带拼接近 3 天未蒸馏的 `extensions/ad_hoc/notes/*.md` 卡片（单卡 ≤ 1,500 B、总计 ≤ 3,500 B，UTF-8 安全截断），`Updating memories` 段明确尊重用户/项目 `AGENTS.md` 写入优先级并明确 `{base_path}/MEMORY.md` 路径消歧。

---

## 解冲突的规则（退出码 10）

1. 先跑 `git status`：有 `Unmerged paths` = 真冲突；只有 `rebase in progress` 而无冲突 = 上次未继续。
2. **撞到以下四种情况立即停下报告，什么都不改**：
   - 任何 **Rust 文件（`*.rs`）冲突**（尤其是 `path_manager.rs`、`memory_workspace.rs`、`workspace.rs`、`read_path.rs`）；
   - 单次冲突文件数 **> 3 个**；
   - 定制提交整条消失（rebase 静默跳过）；
   - `package.json` 构建脚本或核心架构大幅重构。
3. 否则按「**优先保留上游，把我们的几行定制加回去**」原则解冲突（注意 rebase 期间 `--ours` 是上游、`--theirs` 是我们）。
4. `git add <已解文件>` + `GIT_EDITOR=true git rebase --continue`；若下一个提交继续冲突回到第 2 步。
5. 全部解完后运行：`node scripts/fork-sync/nightly.mjs --finish`。
6. **严禁手动 `git push`，严禁 `git rebase --abort`**（会丢掉已解好的部分）。
