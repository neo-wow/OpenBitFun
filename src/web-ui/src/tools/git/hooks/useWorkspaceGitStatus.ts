/**
 * File-tree Git status source.
 *
 * Reuses GitStateManager's status layer (2s local polling, focus refresh and
 * operation-driven refresh) instead of introducing a separate watcher.
 */
import { useMemo } from 'react';
import type { FileGitStatus } from '@/tools/file-system/types';
import { FILE_GIT_STATUS_PRIORITY } from '@/tools/file-system/types';
import type { GitFileStatusDetail } from '../types/repository';
import { useGitState } from './useGitState';

/** Git emits letter codes (M, A, D, R, T, C, ?), sometimes combined. */
export function gitStatusCodeToKind(status: string): FileGitStatus | null {
  if (!status) return null;
  if (status.includes('C')) return 'conflict';
  if (status.includes('D')) return 'deleted';
  if (status.includes('A')) return 'added';
  if (status.includes('R')) return 'renamed';
  if (status.includes('M') || status.includes('T')) return 'modified';
  if (status.includes('?')) return 'untracked';
  return null;
}

function putStatus(map: Map<string, FileGitStatus>, path: string, kind: FileGitStatus | null): void {
  if (!kind || !path) return;
  const current = map.get(path);
  if (!current || FILE_GIT_STATUS_PRIORITY[kind] > FILE_GIT_STATUS_PRIORITY[current]) {
    map.set(path, kind);
  }
}

export function buildFileGitStatusMap(
  staged: GitFileStatusDetail[],
  unstaged: GitFileStatusDetail[],
  untracked: string[],
  conflicts: string[],
): Map<string, FileGitStatus> {
  const result = new Map<string, FileGitStatus>();
  for (const path of conflicts) putStatus(result, path, 'conflict');
  for (const file of staged) putStatus(result, file.path, gitStatusCodeToKind(file.status));
  for (const file of unstaged) putStatus(result, file.path, gitStatusCodeToKind(file.status));
  for (const path of untracked) putStatus(result, path, 'untracked');
  return result;
}

export interface UseWorkspaceGitStatusOptions {
  workspaceId?: string;
  workspacePath?: string;
  isActive?: boolean;
}

export function useWorkspaceGitStatus({
  workspaceId,
  workspacePath,
  isActive = true,
}: UseWorkspaceGitStatusOptions): Map<string, FileGitStatus> {
  const { staged, unstaged, untracked, conflicts } = useGitState({
    repositoryPath: { workspaceId: workspaceId || '', repositoryPath: workspacePath },
    isActive: Boolean(isActive && workspaceId),
    layers: ['status'],
    debugSource: 'use_workspace_git_status',
  });

  return useMemo(
    () => buildFileGitStatusMap(staged, unstaged, untracked, conflicts),
    [staged, unstaged, untracked, conflicts],
  );
}
