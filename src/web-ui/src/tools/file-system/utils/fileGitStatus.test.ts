import { describe, expect, it } from 'vitest';
import { aggregateFileGitStatus, normalizeWorkspaceRelativePath } from './fileGitStatus';

describe('normalizeWorkspaceRelativePath', () => {
  it('strips an absolute workspace prefix and normalizes separators', () => {
    expect(normalizeWorkspaceRelativePath('/Users/me/proj/src/a.ts', '/Users/me/proj/'))
      .toBe('src/a.ts');
    expect(normalizeWorkspaceRelativePath('./src/a.ts')).toBe('src/a.ts');
    expect(normalizeWorkspaceRelativePath('src\\a.ts')).toBe('src/a.ts');
  });
});

describe('aggregateFileGitStatus', () => {
  it('returns undefined when there are no changes', () => {
    expect(aggregateFileGitStatus(new Map())).toBeUndefined();
  });

  it('propagates the highest-priority child status to every parent directory', () => {
    const result = aggregateFileGitStatus(new Map([
      ['src/app/a.ts', 'modified'],
      ['src/app/new.ts', 'added'],
      ['docs/readme.md', 'untracked'],
    ]));

    expect(result?.get('src/app/a.ts')).toBe('modified');
    expect(result?.get('src/app')).toBe('added');
    expect(result?.get('src')).toBe('added');
    expect(result?.get('docs')).toBe('untracked');
  });
});
