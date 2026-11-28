import { FILE_GIT_STATUS_PRIORITY, type FileGitStatus } from '../types';

/** Convert a file-tree path to the workspace-relative form Git status uses. */
export function normalizeWorkspaceRelativePath(path: string, workspacePath?: string): string {
  let normalized = path.replace(/\\/g, '/');
  const root = workspacePath?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root && (normalized === root || normalized.startsWith(`${root}/`))) {
    normalized = normalized.slice(root.length).replace(/^\//, '');
  }
  return normalized.replace(/^\.\//, '');
}

function putAggregateStatus(
  map: Map<string, FileGitStatus>,
  path: string,
  status: FileGitStatus,
): void {
  const current = map.get(path);
  if (!current || FILE_GIT_STATUS_PRIORITY[status] > FILE_GIT_STATUS_PRIORITY[current]) {
    map.set(path, status);
  }
}

/**
 * Map statuses onto tree paths and give every directory the highest-priority
 * status among its descendants, so folder rows are colored too.
 */
export function aggregateFileGitStatus(
  statusByPath: Map<string, FileGitStatus>,
  workspacePath?: string,
): Map<string, FileGitStatus> | undefined {
  if (!statusByPath.size) return undefined;
  const result = new Map<string, FileGitStatus>();
  for (const [path, status] of statusByPath) {
    const relative = normalizeWorkspaceRelativePath(path, workspacePath);
    if (!relative) continue;
    putAggregateStatus(result, relative, status);
    const segments = relative.split('/').filter(Boolean);
    for (let i = 1; i < segments.length; i += 1) {
      putAggregateStatus(result, segments.slice(0, i).join('/'), status);
    }
  }
  return result;
}
