// Deterministic, zero-LLM Git repository state & turn-delta tracker for cross-session project awareness.
// Uses `git --no-optional-locks` with tight timeouts so background checks never contend for `.git/index.lock`
// or delay user message turns.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectActivityCommit } from '@nopear/protocol';
import { summarizeTouchedPaths } from '@nopear/core/projectActivity';

const GIT_TIMEOUT_MS = 1_500;
const GIT_MAX_BUFFER = 512 * 1024;
/** Allow small clock skew around `turnStartedAtMs` when matching committer timestamps `%ct`. */
const COMMIT_TIME_SKEW_SEC = 10;

export interface GitTurnSnapshot {
  isGitRepo: boolean;
  repoRoot?: string;
  headSha?: string;
  gitBranch?: string;
  /** Repo-root-relative path -> porcelain status signature before the turn started. */
  dirtyEntries: Map<string, string>;
}

export interface GitTurnDelta {
  isGitRepo: boolean;
  gitBranch?: string;
  /** Commits genuinely authored/committed during this turn (`committerTs >= turnStartedAtSec - skew`). */
  commits: ProjectActivityCommit[];
  /** Summarized top-level / monorepo module buckets touched by `commits`. */
  commitTouchedPaths: string[];
  /** Summarized top-level / monorepo module buckets with uncommitted edits created/modified during this turn. */
  dirtyTouchedPaths: string[];
}

function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', cwd, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_BUFFER,
        env: {
          ...process.env,
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

function unquotePorcelainPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

/**
 * Parse `git status --porcelain=v2 --branch -unormal` output into `headSha`, `gitBranch`, and `dirtyEntries`.
 */
export function parsePorcelainV2Status(raw: string): {
  headSha?: string;
  gitBranch?: string;
  dirtyEntries: Map<string, string>;
} {
  let headSha: string | undefined;
  let gitBranch: string | undefined;
  const dirtyEntries = new Map<string, string>();

  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      if (oid && oid !== '(initial)' && /^[0-9a-f]{7,64}$/i.test(oid)) {
        headSha = oid;
      }
      continue;
    }
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      if (head && head !== '(detached)') {
        gitBranch = head;
      }
      continue;
    }
    if (line.startsWith('1 ') || line.startsWith('u ')) {
      // Format (`1`): `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` (9 space-separated tokens, path may contain spaces)
      // Format (`u`): `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>` (11 tokens)
      const tokenCount = line.startsWith('1 ') ? 8 : 10;
      let idx = 0;
      let ok = true;
      for (let t = 0; t < tokenCount; t++) {
        const nextSpace = line.indexOf(' ', idx);
        if (nextSpace < 0) {
          ok = false;
          break;
        }
        idx = nextSpace + 1;
      }
      if (!ok) continue;
      const sig = line.slice(0, idx).trim();
      const relPath = unquotePorcelainPath(line.slice(idx));
      if (relPath) dirtyEntries.set(relPath, sig);
      continue;
    }
    if (line.startsWith('2 ')) {
      // Rename/copy: `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\t<origPath>` (9 space tokens before `<path>\t<origPath>`)
      let idx = 0;
      let ok = true;
      for (let t = 0; t < 9; t++) {
        const nextSpace = line.indexOf(' ', idx);
        if (nextSpace < 0) {
          ok = false;
          break;
        }
        idx = nextSpace + 1;
      }
      if (!ok) continue;
      const sig = line.slice(0, idx).trim();
      const rest = line.slice(idx);
      const tabIdx = rest.indexOf('\t');
      const newPath = unquotePorcelainPath(tabIdx >= 0 ? rest.slice(0, tabIdx) : rest);
      if (newPath) dirtyEntries.set(newPath, sig);
      continue;
    }
    if (line.startsWith('? ')) {
      const relPath = unquotePorcelainPath(line.slice(2));
      if (relPath) dirtyEntries.set(relPath, '?');
    }
  }

  return { headSha, gitBranch, dirtyEntries };
}

/**
 * Capture a lightweight non-locking Git snapshot of `cwd` before a session turn starts.
 */
export async function captureGitSnapshot(cwd: string): Promise<GitTurnSnapshot> {
  if (!cwd) return { isGitRepo: false, dirtyEntries: new Map() };
  const [statusOut, rootOut] = await Promise.all([
    runGit(cwd, ['status', '--porcelain=v2', '--branch', '-uall']),
    runGit(cwd, ['rev-parse', '--show-toplevel']),
  ]);
  if (statusOut === null) {
    return { isGitRepo: false, dirtyEntries: new Map() };
  }
  const parsed = parsePorcelainV2Status(statusOut);
  const repoRoot = rootOut?.trim() || undefined;
  return {
    isGitRepo: true,
    repoRoot,
    headSha: parsed.headSha,
    gitBranch: parsed.gitBranch,
    dirtyEntries: parsed.dirtyEntries,
  };
}

/**
 * Compare post-turn Git state against `before` snapshot to deterministically extract:
 * 1. Live `gitBranch` (if switched or initialized during the turn)
 * 2. New commits created during this turn (`committerTs >= turnStartedAtSec - skew`, ignoring branch checkouts of old commits)
 * 3. Newly modified or re-edited uncommitted files during this turn
 */
export async function collectGitTurnDelta(
  before: GitTurnSnapshot,
  cwd: string,
  turnStartedAtMs: number,
): Promise<GitTurnDelta> {
  const after = await captureGitSnapshot(cwd);
  if (!after.isGitRepo) {
    return {
      isGitRepo: false,
      commits: [],
      commitTouchedPaths: [],
      dirtyTouchedPaths: [],
    };
  }

  const minCommitSec = Math.floor(turnStartedAtMs / 1000) - COMMIT_TIME_SKEW_SEC;
  const commits: ProjectActivityCommit[] = [];
  let commitTouchedPaths: string[] = [];

  if (after.headSha && after.headSha !== before.headSha) {
    const logRangeArgs = before.headSha
      ? ['log', '--max-count=8', '--format=%h%x09%H%x09%ct%x09%s', `${before.headSha}..${after.headSha}`]
      : ['log', '--max-count=5', '--format=%h%x09%H%x09%ct%x09%s', after.headSha];
    const logOut = await runGit(cwd, logRangeArgs);
    const fullShas: string[] = [];
    if (logOut) {
      const lines = logOut.split(/\r?\n/).filter(Boolean);
      // Reverse so chronological order (oldest -> newest within this turn)
      for (const line of lines.reverse()) {
        const parts = line.split('\t');
        if (parts.length < 4) continue;
        const shortSha = parts[0]!.trim();
        const fullSha = parts[1]!.trim();
        const ct = Number(parts[2]!.trim());
        const subject = parts.slice(3).join('\t').trim();
        if (!shortSha || !subject) continue;
        if (Number.isFinite(ct) && ct < minCommitSec) continue;
        commits.push({ sha: shortSha, subject });
        if (fullSha) fullShas.push(fullSha);
      }
    }

    if (fullShas.length > 0) {
      const allPaths: string[] = [];
      for (const sha of fullShas) {
        // `--root` handles the initial commit of a fresh repository too
        const diffOut = await runGit(cwd, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha]);
        if (diffOut) {
          for (const p of diffOut.split(/\r?\n/)) {
            if (p.trim()) allPaths.push(p.trim());
          }
        }
      }
      commitTouchedPaths = summarizeTouchedPaths(allPaths);
    }
  }

  // Detect uncommitted dirty files created or modified during this turn
  const changedDirtyFiles: string[] = [];
  const repoRoot = after.repoRoot || before.repoRoot || cwd;
  const statChecks: Promise<void>[] = [];

  for (const [relPath, afterSig] of after.dirtyEntries.entries()) {
    const beforeSig = before.dirtyEntries.get(relPath);
    if (beforeSig === undefined || beforeSig !== afterSig) {
      changedDirtyFiles.push(relPath);
      continue;
    }
    // Same status code as before turn: check mtime so re-editing an already-dirty file is still caught!
    if (statChecks.length < 40) {
      statChecks.push(
        stat(join(repoRoot, relPath))
          .then((st) => {
            if (st.mtimeMs >= turnStartedAtMs - 1000) {
              changedDirtyFiles.push(relPath);
            }
          })
          .catch(() => {}),
      );
    }
  }
  if (statChecks.length > 0) {
    await Promise.all(statChecks);
  }

  return {
    isGitRepo: true,
    gitBranch: after.gitBranch,
    commits,
    commitTouchedPaths,
    dirtyTouchedPaths: summarizeTouchedPaths(changedDirtyFiles),
  };
}
