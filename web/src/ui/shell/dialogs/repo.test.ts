import { describe, expect, it } from 'vitest';
import { parseRepo } from './repo';

describe('parseRepo', () => {
  it('reads owner/repo', () => {
    expect(parseRepo('octocat/Hello-World')).toEqual({ owner: 'octocat', repo: 'Hello-World' });
    expect(parseRepo('  preactjs/preact  ')).toEqual({ owner: 'preactjs', repo: 'preact' });
    expect(parseRepo('user/repo.name_x')).toEqual({ owner: 'user', repo: 'repo.name_x' });
  });

  it('reads GitHub links in the forms people paste', () => {
    const want = { owner: 'octocat', repo: 'Spoon-Knife' };
    expect(parseRepo('https://github.com/octocat/Spoon-Knife')).toEqual(want);
    expect(parseRepo('http://www.github.com/octocat/Spoon-Knife/')).toEqual(want);
    expect(parseRepo('github.com/octocat/Spoon-Knife')).toEqual(want);
    expect(parseRepo('https://github.com/octocat/Spoon-Knife.git')).toEqual(want);
    expect(parseRepo('git@github.com:octocat/Spoon-Knife.git')).toEqual(want);
    expect(parseRepo('https://github.com/octocat/Spoon-Knife?tab=readme-ov-file#top')).toEqual(want);
  });

  it('picks up a branch', () => {
    expect(parseRepo('octocat/Spoon-Knife@test-branch')).toEqual({ owner: 'octocat', repo: 'Spoon-Knife', ref: 'test-branch' });
    expect(parseRepo('https://github.com/octocat/Spoon-Knife/tree/test-branch')).toEqual({ owner: 'octocat', repo: 'Spoon-Knife', ref: 'test-branch' });
    expect(parseRepo('https://github.com/octocat/Spoon-Knife/blob/main/index.html')).toEqual({ owner: 'octocat', repo: 'Spoon-Knife', ref: 'main' });
  });

  it('rejects what is not a GitHub repo', () => {
    for (const bad of ['', '   ', 'octocat', 'octocat/', '/repo', 'a b/c', 'https://gitlab.com/a/b', 'https://example.com/a/b', 'octocat/Spoon-Knife/issues/3', '-bad/repo', 'owner/..', 'ftp://github.com/a/b']) {
      expect([bad, parseRepo(bad)]).toEqual([bad, null]);
    }
  });
});
