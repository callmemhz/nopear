// Isolated Git worktree provisioner for Linked Sessions (`useWorktree: true`).
// Creates worktrees under `$NOPEAR_HOME/worktrees/<repoName>/<branch>-<short>` so parallel
// child session cards never dirty the main checkout or collide on uncommitted changes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomId } from '@nopear/core/crypto';

export function sanitizeGitBranchName(raw: string | undefined, fallbackPrefix = 'card'): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-./]+|[-./]+$/g, '')
    .replace(/\.lock$/i, '')
    .slice(0, 60);
  return cleaned || `${fallbackPrefix}-${randomId(4).toLowerCase()}`;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export interface PreparedWorktree {
  cwd: string;
  gitBranch?: string;
}

/**
 * If `baseCwd` is inside a Git repository, creates an isolated `git worktree` under `<nopearHome>/worktrees/...`
 * on branch `branchName` (defaulting to `linkName` or `card-<short>`).
 * If `baseCwd` is not a Git repository (or has no commits yet), gracefully falls back to `{ cwd: baseCwd }`.
 */
export function prepareSessionWorktree(opts: {
  baseCwd: string;
  nopearHome: string;
  branchName?: string;
  linkName?: string;
  sourceBranch?: string;
}): PreparedWorktree {
  if (!existsSync(opts.baseCwd)) {
    return { cwd: opts.baseCwd };
  }

  let repoRoot: string;
  try {
    repoRoot = git(opts.baseCwd, ['rev-parse', '--show-toplevel']);
    // Ensure repo has at least one commit (`HEAD` exists)
    git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    return { cwd: opts.baseCwd };
  }

  const shortSuffix = randomId(4).toLowerCase().replace(/[^a-z0-9]/g, 'x') || 'wt';
  const desiredBranch = sanitizeGitBranchName(opts.branchName || opts.linkName, 'card');
  const repoSlug = basename(repoRoot).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo';
  const dirSlug = desiredBranch.replace(/\//g, '-');
  const wtParent = join(opts.nopearHome, 'worktrees', repoSlug);
  mkdirSync(wtParent, { recursive: true });
  const wtDir = join(wtParent, `${dirSlug}-${shortSuffix}`);

  // Determine base ref if `sourceBranch` was requested and exists locally
  let baseRef = 'HEAD';
  if (opts.sourceBranch && opts.sourceBranch.trim()) {
    const candidate = opts.sourceBranch.trim();
    try {
      git(repoRoot, ['rev-parse', '--verify', candidate]);
      baseRef = candidate;
    } catch {
      baseRef = 'HEAD';
    }
  }

  // 1) Try creating a fresh branch `-b <desiredBranch>` from `baseRef`
  try {
    git(repoRoot, ['worktree', 'add', '-b', desiredBranch, wtDir, baseRef]);
    return { cwd: wtDir, gitBranch: desiredBranch };
  } catch {
    // Branch might already exist
  }

  // 2) Try checking out existing `<desiredBranch>` directly if not checked out in another worktree
  try {
    git(repoRoot, ['worktree', 'add', wtDir, desiredBranch]);
    return { cwd: wtDir, gitBranch: desiredBranch };
  } catch {
    // Already checked out in main repo or another worktree — suffix branch name cleanly
  }

  // 3) Create unique suffixed branch `<desiredBranch>-<shortSuffix>`
  const fallbackBranch = `${desiredBranch}-${shortSuffix}`;
  try {
    git(repoRoot, ['worktree', 'add', '-b', fallbackBranch, wtDir, baseRef]);
    return { cwd: wtDir, gitBranch: fallbackBranch };
  } catch {
    return { cwd: opts.baseCwd };
  }
}
