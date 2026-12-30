jest.mock('expo-file-system', () => ({
  Directory: class MockDirectory {
    uri = 'file:///document/jarvis-sandbox/workspace';
    exists = false;
    create() {}
    list() {
      return [];
    }
  },
  File: class MockFile {
    exists = false;
  },
  Paths: {
    document: { uri: 'file:///document' },
    cache: { uri: 'file:///cache' },
  },
}));

import {
  isGitCommand,
  toRepoRelPath,
  tokenizeGitCommand,
} from '@/services/sandbox/harmonyGit';

describe('harmonyGit command parsing', () => {
  it('detects git commands only at start', () => {
    expect(isGitCommand('git status')).toBe(true);
    expect(isGitCommand('  git log --oneline')).toBe(true);
    expect(isGitCommand('echo git status')).toBe(false);
    expect(isGitCommand('github')).toBe(false);
  });

  it('tokenizes quoted commit messages', () => {
    expect(tokenizeGitCommand('git commit -m "first commit"')).toEqual([
      'git',
      'commit',
      '-m',
      'first commit',
    ]);
    expect(tokenizeGitCommand("git commit -m 'a b'")).toEqual([
      'git',
      'commit',
      '-m',
      'a b',
    ]);
    expect(tokenizeGitCommand('git add -A')).toEqual(['git', 'add', '-A']);
  });

  it('maps cwd-relative paths to repo-relative', () => {
    expect(toRepoRelPath('proj', 'proj', 'a.txt')).toBe('a.txt');
    expect(toRepoRelPath('proj', 'proj/sub', 'a.txt')).toBe('sub/a.txt');
    expect(toRepoRelPath('', 'sub', 'a.txt')).toBe('sub/a.txt');
    expect(toRepoRelPath('proj', 'proj/sub', '.')).toBe('sub');
    expect(toRepoRelPath('proj', 'proj/sub', '-A')).toBe('-A');
    expect(toRepoRelPath('proj', 'proj', '/workspace/proj/a.txt')).toBe(
      'proj/a.txt',
    );
  });
});
