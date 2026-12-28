import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSessionWorktree } from './git-worktree';

test('prepareSessionWorktree creates isolated worktree + branch and handles collisions + non-git fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nopear-wt-test-'));
  try {
    const repo = join(root, 'repo');
    const home = join(root, 'home');
    const nonGit = join(root, 'plain');

    execFileSync('git', ['init', repo], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@nopear.dev'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'NoPear Test'], { stdio: 'ignore' });
    writeFileSync(join(repo, 'README.md'), '# hello\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const wt1 = await prepareSessionWorktree({
      baseCwd: repo,
      nopearHome: home,
      linkName: 'studio',
      branchName: 'feat/studio-pbr',
    });
    assert.notEqual(wt1.cwd, repo);
    assert.equal(existsSync(join(wt1.cwd, 'README.md')), true);
    assert.equal(wt1.gitBranch, 'feat/studio-pbr');

    // Second worktree requesting the same branchName gets a non-colliding branch suffix automatically
    const wt2 = await prepareSessionWorktree({
      baseCwd: repo,
      nopearHome: home,
      linkName: 'studio',
      branchName: 'feat/studio-pbr',
    });
    assert.notEqual(wt2.cwd, wt1.cwd);
    assert.ok(wt2.gitBranch?.startsWith('feat/studio-pbr-'), `expected suffixed branch, got ${wt2.gitBranch}`);

    // Non-git directory gracefully falls back to baseCwd
    const fallback = await prepareSessionWorktree({
      baseCwd: nonGit,
      nopearHome: home,
      linkName: 'plain',
    });
    assert.equal(fallback.cwd, nonGit);
    assert.equal(fallback.gitBranch, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
