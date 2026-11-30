#!/usr/bin/env node
/**
 * Check that every customization this OpenBitFun fork depends on survived an
 * upstream sync.
 *
 * Usage:
 *   pnpm run verify-customizations
 *
 * Exit 0 when every check passes, 4 otherwise.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root =
  process.env.VERIFY_CUSTOMIZATIONS_ROOT ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const read = (rel) => {
  const abs = join(root, rel);
  if (!existsSync(abs)) throw new Error(`${rel} 不存在`);
  return readFileSync(abs, "utf8");
};

const assertContains = (rel, needles) => {
  const text = read(rel);
  for (const needle of needles) {
    if (!text.includes(needle)) {
      throw new Error(`${rel} 缺少预期片段：${needle}`);
    }
  }
};

/** 1. App-scoped shortcuts (Cmd+E / Cmd+J / Cmd+T) + 3-locale settings labels. */
function checkAppShortcuts() {
  assertContains("src/web-ui/src/shared/constants/shortcuts.ts", [
    "id: 'panel.focusFiles'",
    "id: 'terminal.new'",
    "id: 'context.new'",
  ]);
  assertContains("src/web-ui/src/app/hooks/useGlobalSceneShortcuts.ts", [
    "'terminal.new'",
    "'context.new'",
  ]);
  assertContains("src/web-ui/src/app/layout/AppLayout.tsx", [
    "panel.focusFiles",
  ]);
  for (const locale of ["zh-CN", "en-US", "zh-TW"]) {
    assertContains(`src/web-ui/src/locales/${locale}/settings.json`, [
      '"focusFiles"',
      '"new"',
    ]);
  }
  return "panel.focusFiles / terminal.new / context.new + 3 语言文案";
}

/** 2. File explorer Git status coloring for files & aggregated directories. */
function checkFileTreeGitColors() {
  assertContains("src/web-ui/src/tools/file-system/utils/fileGitStatus.ts", [
    "FILE_GIT_STATUS_PRIORITY",
  ]);
  read("src/web-ui/src/tools/file-system/utils/fileGitStatus.test.ts");
  assertContains("src/web-ui/src/tools/git/hooks/useWorkspaceGitStatus.ts", [
    "useWorkspaceGitStatus",
  ]);
  read("src/web-ui/src/tools/git/hooks/useWorkspaceGitStatus.test.ts");
  assertContains("src/web-ui/src/app/components/panels/FilesPanel.tsx", [
    "useWorkspaceGitStatus",
    "gitStatusByPath",
  ]);
  assertContains("src/web-ui/src/tools/file-system/components/FileExplorer.tsx", [
    "gitStatus",
  ]);
  assertContains("src/web-ui/src/tools/file-system/styles/FileExplorer.scss", [
    "git-status",
  ]);
  assertContains("src/web-ui/src/tools/file-system/types/index.ts", [
    "gitStatus",
  ]);
  return "fileGitStatus + useWorkspaceGitStatus + FilesPanel/FileExplorer 样式与测试";
}

/** 3. GitStateManager polls `status` layer for local repos with status subscribers. */
function checkGitStateStatusPolling() {
  assertContains("src/web-ui/src/tools/git/state/GitStateManager.ts", [
    "hasStatusSubscriber",
    "includes('status')",
    "['basic', 'status']",
  ]);
  read("src/web-ui/src/tools/git/state/GitStateManager.test.ts");
  return "hasStatusSubscriber + ['basic', 'status'] 轮询与测试";
}

/** 4. External memories_root_dir (env + memories-root.txt) & baseline git-dir path. */
function checkExternalMemoriesRoot() {
  assertContains(
    "src/crates/assembly/core/src/infrastructure/app_paths/path_manager.rs",
    [
      "fn memories_baseline_git_dir",
      "fn memories_root_override_file",
      "OPENBITFUN_MEMORIES_ROOT",
      "memories-root.txt",
      "workspace-baseline.git",
    ],
  );
  return "OPENBITFUN_MEMORIES_ROOT + memories-root.txt + memories_baseline_git_dir";
}

/** 5. External baseline git-dir keeps memories root free of nested `.git`. */
function checkExternalBaselineGitDir() {
  assertContains(
    "src/crates/services/services-core/src/session/memory_workspace.rs",
    [
      "pub async fn ensure_memory_workspace_git_baseline_at",
      "pub async fn reset_memory_workspace_git_baseline_at",
      "pub async fn memory_workspace_diff_at",
      "set_workdir(root, false)",
      "external_git_dir_preserves_parent_repo_and_creates_no_nested_git",
    ],
  );
  assertContains(
    "src/crates/assembly/core/src/agentic/memories/workspace.rs",
    [
      "fn baseline_git_dir_for_root",
      "ensure_memory_workspace_git_baseline_at",
      "memory_workspace_diff_at",
      "reset_memory_workspace_git_baseline_at",
    ],
  );
  return "memory_workspace *_at + set_workdir(root, false) + workspace.rs 3 处调用";
}

/** 6. Read-path reminder appends recent unmerged ad_hoc/notes/ cards (last 3 days). */
function checkRecentAdHocNotesReadPath() {
  assertContains(
    "src/crates/assembly/core/src/agentic/memories/read_path.rs",
    [
      "RECENT_AD_HOC_NOTES_DAYS",
      "async fn load_recent_ad_hoc_notes",
      "RECENT AD_HOC NOTES",
      "memory_read_path_appends_recent_ad_hoc_notes",
      "Follow user/project AGENTS.md rules for when to write cross-session memories",
      "Do not edit {base_path}/MEMORY.md or {base_path}/memory_summary.md",
    ],
  );
  return "read_path.rs 近 3 天 ad_hoc/notes 注入、AGENTS.md 优先级与单测";
}

const CHECKS = [
  ["应用快捷键与三语言文案", checkAppShortcuts],
  ["文件树 Git 状态着色", checkFileTreeGitColors],
  ["文件树 Git 状态轮询层修复", checkGitStateStatusPolling],
  ["外置 memories_root_dir 配置", checkExternalMemoriesRoot],
  ["外置 baseline git-dir（无嵌套 .git）", checkExternalBaselineGitDir],
  ["read_path 近期 ad_hoc 卡片补位", checkRecentAdHocNotesReadPath],
];

let failed = 0;
for (const [name, fn] of CHECKS) {
  try {
    const detail = fn();
    console.log(`✓ ${name}：${detail}`);
  } catch (error) {
    failed += 1;
    console.error(`✗ ${name}：${error.message}`);
  }
}

if (failed > 0) {
  console.error(`\n定制自检失败：${failed}/${CHECKS.length} 项未通过`);
  process.exit(4);
}
console.log(`\n定制自检全部通过：${CHECKS.length}/${CHECKS.length}`);
