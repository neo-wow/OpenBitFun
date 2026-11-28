import { describe, expect, it } from 'vitest';
import { buildFileGitStatusMap, gitStatusCodeToKind } from './useWorkspaceGitStatus';

describe('gitStatusCodeToKind', () => {
  it('maps Git letter codes to file-tree status kinds', () => {
    expect(gitStatusCodeToKind('M')).toBe('modified');
    expect(gitStatusCodeToKind('A')).toBe('added');
    expect(gitStatusCodeToKind('D')).toBe('deleted');
    expect(gitStatusCodeToKind('R')).toBe('renamed');
    expect(gitStatusCodeToKind('C')).toBe('conflict');
    expect(gitStatusCodeToKind('?')).toBe('untracked');
    expect(gitStatusCodeToKind('')).toBeNull();
  });

  it('uses the most severe code when Git combines several statuses', () => {
    expect(gitStatusCodeToKind('AM')).toBe('added');
    expect(gitStatusCodeToKind('MD')).toBe('deleted');
  });
});

describe('buildFileGitStatusMap', () => {
  it('keeps the highest-priority status for each path', () => {
    const map = buildFileGitStatusMap(
      [{ path: 'src/a.ts', status: 'M' }],
      [{ path: 'src/a.ts', status: 'D' }, { path: 'docs/readme.md', status: 'M' }],
      ['src/new.ts', 'docs/readme.md'],
      ['docs/readme.md'],
    );

    expect(map.get('src/a.ts')).toBe('deleted');
    expect(map.get('docs/readme.md')).toBe('conflict');
    expect(map.get('src/new.ts')).toBe('untracked');
  });
});
