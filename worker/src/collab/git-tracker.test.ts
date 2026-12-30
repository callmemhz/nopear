import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureGitSnapshot, collectGitTurnDelta, parsePorcelainV2Status } from './git-tracker';

function git(cwd: string, args: string[], envExtra?: Record<string, string>): void {
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@nopear.dev',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@nopear.dev',
      ...envExtra,
    },
  });
}

test('parsePorcelainV2Status parses branch, oid, tracked edits, renames, and untracked files', () => {
  const sample = [
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head feat/live-digest',
    '1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb packages/core/src/index.ts',
    '2 R. N... 100644 100644 100644 aaaaaaa bbbbbbb R100 apps/web/new.tsx\tapps/web/old.tsx',
    '? services/auth/token.ts',
  ].join('\n');
  const parsed = parsePorcelainV2Status(sample);
  assert.equal(parsed.headSha, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(parsed.gitBranch, 'feat/live-digest');
  assert.deepEqual([...parsed.dirtyEntries.keys()], [
    'packages/core/src/index.ts',
    'apps/web/new.tsx',
    'services/auth/token.ts',
  ]);
});

test('collectGitTurnDelta detects real turn commits + touched buckets and ignores checking out an old branch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nopear-git-tracker-'));
  try {
    git(dir, ['init', '-b', 'main']);
    mkdirSync(join(dir, 'packages/protocol/src'), { recursive: true });
    mkdirSync(join(dir, 'apps/studio'), { recursive: true });
    writeFileSync(join(dir, 'packages/protocol/src/index.ts'), 'export const v = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init main'], {
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    });

    // Create an old branch committed in the past
    git(dir, ['checkout', '-b', 'old-feature']);
    writeFileSync(join(dir, 'apps/studio/old.ts'), 'export const old = true;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'old commit from last week'], {
      GIT_AUTHOR_DATE: '2026-01-02T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-02T00:00:00Z',
    });
    git(dir, ['checkout', 'main']);

    // 1. Switching to `old-feature` updates gitBranch, without misreporting the old commit as a new turn commit!
    const snap1 = await captureGitSnapshot(dir);
    assert.equal(snap1.gitBranch, 'main');
    const turn1Start = Date.now();
    git(dir, ['checkout', 'old-feature']);
    const deltaCheckoutOld = await collectGitTurnDelta(snap1, dir, turn1Start);
    assert.equal(deltaCheckoutOld.gitBranch, 'old-feature');
    assert.equal(deltaCheckoutOld.commits.length, 0);

    // 2. Authoring a fresh commit during a turn reports exact commit + touched module buckets
    const snap2 = await captureGitSnapshot(dir);
    const turn2Start = Date.now();
    writeFileSync(join(dir, 'packages/protocol/src/index.ts'), 'export const v = 2;\n');
    writeFileSync(join(dir, 'apps/studio/editor.ts'), 'export const editor = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'feat: add protocol v2 handshake']);
    const deltaCommit = await collectGitTurnDelta(snap2, dir, turn2Start);
    assert.equal(deltaCommit.commits.length, 1);
    assert.equal(deltaCommit.commits[0]!.subject, 'feat: add protocol v2 handshake');
    assert.deepEqual(deltaCommit.commitTouchedPaths.sort(), ['apps/studio', 'packages/protocol']);

    // 3. Uncommitted dirty edits during a turn report dirtyTouchedPaths while pre-existing dirty files stay quiet
    const snap3 = await captureGitSnapshot(dir);
    const turn3Start = Date.now();
    mkdirSync(join(dir, 'services/rec'), { recursive: true });
    writeFileSync(join(dir, 'services/rec/ranker.ts'), 'export const rank = 1;\n');
    const deltaDirty = await collectGitTurnDelta(snap3, dir, turn3Start);
    assert.equal(deltaDirty.commits.length, 0);
    assert.deepEqual(deltaDirty.dirtyTouchedPaths, ['services/rec']);

    // Next read-only turn where nothing changed -> 0 dirtyTouchedPaths!
    const snap4 = await captureGitSnapshot(dir);
    const deltaReadOnly = await collectGitTurnDelta(snap4, dir, Date.now() + 2000);
    assert.equal(deltaReadOnly.commits.length, 0);
    assert.deepEqual(deltaReadOnly.dirtyTouchedPaths, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
