// Export NoPear sessions (newly created sessions + incremental turns on migrated `cli_ccd_*` sessions)
// back into Claude Desktop (`~/Library/Application Support/Claude/claude-code-sessions/...` + `~/.claude/projects/...`).
//
// Guarantees:
// 1. Creates a full timestamped backup under `~/.nopear/backups/ccd-export-<ts>/` before writing anything.
// 2. Preserves parent-child Linked Session hierarchy (`parentSessionId` + `linkName` -> `spawnedFrom` + `startChain`).
// 3. Links rotated `cliSessionId` chains via native `priorCliSessionIds` + `priorCliSessionLeftAt` so zero turns are lost.
// 4. Synthesizes native `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` transcripts for non-Claude sessions (e.g. imported AGY).
// 5. Rewrites `<linked-sessions-reminder>` / `<conversation-history>` to `<system-reminder>` on idle transcripts so Claude Desktop
//    hides system reminders instead of rendering raw XML inside user bubbles, while skipping any file actively mid-write.
//
// Usage:
//   npm run export-claude -w @nopear/worker -- [--since 2026-12-29T02:27:00Z] [--dry-run]
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Message } from '@nopear/protocol';
import type { SessionMeta } from './agent/meta-store';
import { loadConfig } from './config';

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, '-');
}

function extractCliId(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
    return ((raw as { id: string }).id).trim() || null;
  }
  return null;
}

function findActiveCcdWorkspaceDir(baseDir: string): string {
  let bestDir = '';
  let bestMtime = 0;
  for (const acct of readdirSync(baseDir, { withFileTypes: true })) {
    if (!acct.isDirectory()) continue;
    const acctPath = join(baseDir, acct.name);
    for (const org of readdirSync(acctPath, { withFileTypes: true })) {
      if (!org.isDirectory()) continue;
      const orgPath = join(acctPath, org.name);
      for (const f of readdirSync(orgPath)) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        const st = statSync(join(orgPath, f));
        if (st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestDir = orgPath;
        }
      }
    }
  }
  if (!bestDir) {
    throw new Error(`No active Claude Desktop workspace found under ${baseDir}`);
  }
  return bestDir;
}

function findClaudeJsonlPath(claudeProjectsDir: string, cliSessionId: string, preferredCwd?: string): string | null {
  if (preferredCwd) {
    const enc = encodeClaudeProjectDir(preferredCwd);
    const direct = join(claudeProjectsDir, enc, `${cliSessionId}.jsonl`);
    if (existsSync(direct)) return direct;
  }
  if (!existsSync(claudeProjectsDir)) return null;
  for (const d of readdirSync(claudeProjectsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const candidate = join(claudeProjectsDir, d.name, `${cliSessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface JsonlStats {
  lastAssistantUuid: string | null;
  completedTurns: number;
  firstTsMs: number | null;
  lastTsMs: number | null;
}

function inspectClaudeJsonl(jsonlPath: string): JsonlStats {
  let lastAssistantUuid: string | null = null;
  let completedTurns = 0;
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;
  const content = readFileSync(jsonlPath, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        uuid?: string;
        timestamp?: string;
        message?: { content?: Array<{ type?: string }> };
      };
      if (typeof obj.timestamp === 'string') {
        const ms = Date.parse(obj.timestamp);
        if (Number.isFinite(ms)) {
          if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
          if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
        }
      }
      if (obj.type === 'assistant' && typeof obj.uuid === 'string') {
        lastAssistantUuid = obj.uuid;
        const blocks = obj.message?.content;
        if (Array.isArray(blocks) && blocks.some((b) => b.type === 'text')) {
          completedTurns += 1;
        }
      }
    } catch {
      // ignore malformed lines
    }
  }
  return { lastAssistantUuid, completedTurns, firstTsMs, lastTsMs };
}

function detectGitInfo(cwd: string): {
  gitRoot: string | null;
  commonDir: string | null;
  branch: string | null;
} {
  if (!cwd || !existsSync(cwd)) return { gitRoot: null, commonDir: null, branch: null };
  try {
    const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const commonRaw = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const branch = execFileSync('git', ['-C', cwd, 'branch', '--show-current'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const commonAbs = commonRaw ? resolve(cwd, commonRaw) : null;
    const originRoot =
      commonAbs && basename(commonAbs) === '.git' ? dirname(commonAbs) : top || null;
    return {
      gitRoot: originRoot,
      commonDir: commonAbs,
      branch: branch || null,
    };
  } catch {
    return { gitRoot: null, commonDir: null, branch: null };
  }
}

function rewriteNopearRefsToCcd(
  input: string,
  nopearToLocalId: ReadonlyMap<string, string>,
): string {
  let out = input;
  out = out.replace(
    /<linked-sessions-reminder>([\s\S]*?)<\/linked-sessions-reminder>/g,
    '<system-reminder>$1</system-reminder>',
  );
  out = out.replace(
    /<conversation-history>([\s\S]*?)<\/conversation-history>/g,
    '<system-reminder>$1</system-reminder>',
  );
  out = out.replace(/\(#nopear-session:[^/)]+\/([^)]+)\)/g, (_m, sid: string) => {
    const mapped =
      nopearToLocalId.get(sid) ??
      (sid.startsWith('cli_ccd_') ? `local_${sid.slice('cli_ccd_'.length)}` : null);
    return mapped ? `(#${mapped})` : `(#${sid})`;
  });
  for (const [npId, localId] of nopearToLocalId.entries()) {
    if (out.includes(npId)) {
      out = out.split(npId).join(localId);
    }
  }
  return out;
}

function synthesizeClaudeJsonlFromNopear(opts: {
  nopearJsonlPath: string;
  cliSessionId: string;
  cwd: string;
  title: string;
  nopearToLocalId: ReadonlyMap<string, string>;
}): string[] {
  const rawLines = readFileSync(opts.nopearJsonlPath, 'utf8')
    .split('\n')
    .filter((l) => l.trim());
  const msgs: Message[] = [];
  for (const l of rawLines) {
    try {
      msgs.push(JSON.parse(l) as Message);
    } catch {
      // skip
    }
  }

  // Group into alternating human / assistant text turns so Claude CLI `--resume` sees a clean conversation graph
  const grouped: Array<{ role: 'user' | 'assistant'; text: string; ts: string }> = [];
  for (const m of msgs) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const textParts: string[] = [];
    for (const b of m.blocks) {
      if (b.type === 'text' && b.text.trim()) {
        textParts.push(rewriteNopearRefsToCcd(b.text.trim(), opts.nopearToLocalId));
      } else if (b.type === 'file') {
        const loc = b.path ? ` (${b.path})` : '';
        textParts.push(`[文件: ${b.name}${loc}]`);
      }
    }
    const joined = textParts.join('\n\n').trim();
    if (!joined) continue;
    const prev = grouped[grouped.length - 1];
    if (prev && prev.role === m.role) {
      prev.text = `${prev.text}\n\n${joined}`;
      prev.ts = m.ts || prev.ts;
    } else {
      grouped.push({
        role: m.role,
        text: joined,
        ts: m.ts || new Date().toISOString(),
      });
    }
  }

  const outLines: string[] = [];
  let parentUuid: string | null = null;
  let lastUserUuid: string | null = null;
  let turnIdx = 0;

  for (const g of grouped) {
    const entryUuid = randomUUID();
    const tsIso = g.ts || new Date().toISOString();
    const tsMs = Number.isFinite(Date.parse(tsIso)) ? Date.parse(tsIso) : Date.now();
    if (g.role === 'user') {
      turnIdx += 1;
      const promptId = randomUUID();
      lastUserUuid = entryUuid;
      outLines.push(
        JSON.stringify({
          parentUuid,
          isSidechain: false,
          promptId,
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: g.text }],
          },
          uuid: entryUuid,
          timestamp: tsIso,
          permissionMode: 'auto',
          origin: { kind: 'human' },
          promptSource: 'sdk',
          sentAtMs: tsMs,
          turnOrigin: 'human',
          turnPromptId: promptId,
          turnPosition: { promptIndex: turnIdx, turnIndex: turnIdx },
          turnAttributionKey: entryUuid,
          userType: 'external',
          entrypoint: 'cli',
          cwd: opts.cwd,
          sessionId: opts.cliSessionId,
          version: '2.1.358',
          gitBranch: 'HEAD',
        }),
      );
    } else {
      outLines.push(
        JSON.stringify({
          parentUuid,
          isSidechain: false,
          message: {
            model: 'claude-opus-5-6',
            id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: g.text }],
            container: null,
            stop_reason: 'end_turn',
            stop_sequence: null,
            stop_details: null,
            usage: {
              input_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 1,
            },
          },
          type: 'assistant',
          uuid: entryUuid,
          timestamp: tsIso,
          effort: 'medium',
          perTurnEffort: 'medium',
          madeBy: 'model',
          userType: 'external',
          entrypoint: 'cli',
          cwd: opts.cwd,
          sessionId: opts.cliSessionId,
          version: '2.1.358',
          gitBranch: 'HEAD',
        }),
      );
    }
    parentUuid = entryUuid;
  }

  if (opts.title) {
    outLines.push(
      JSON.stringify({
        type: 'ai-title',
        aiTitle: opts.title,
        sessionId: opts.cliSessionId,
      }),
    );
  }
  if (lastUserUuid) {
    outLines.push(
      JSON.stringify({
        type: 'last-prompt',
        leafUuid: parentUuid ?? lastUserUuid,
        sessionId: opts.cliSessionId,
      }),
    );
  }
  return outLines;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let sinceIso = '2026-12-29T02:27:00Z';
  let dryRun = false;
  let forceClean = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--since' && argv[i + 1]) {
      sinceIso = argv[++i]!;
    } else if (argv[i] === '--dry-run') {
      dryRun = true;
    } else if (argv[i] === '--force') {
      forceClean = true;
    }
  }

  const cfg = loadConfig();
  const nopearHome = cfg.home;
  const sessionsJsonPath = join(nopearHome, 'sessions.json');
  const nopearSessionsDir = join(nopearHome, 'sessions');
  const ccdBaseDir = join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
  const claudeProjectsDir = join(homedir(), '.claude', 'projects');
  const ccdWorkspaceDir = findActiveCcdWorkspaceDir(ccdBaseDir);

  const rawStore = JSON.parse(readFileSync(sessionsJsonPath, 'utf8')) as
    | Record<string, SessionMeta>
    | { sessions: Record<string, SessionMeta> | SessionMeta[] };
  const rawSessions =
    'sessions' in rawStore && rawStore.sessions
      ? Array.isArray(rawStore.sessions)
        ? rawStore.sessions
        : Object.values(rawStore.sessions)
      : Object.values(rawStore as Record<string, SessionMeta>);
  const metaById = new Map<string, SessionMeta>(rawSessions.map((m) => [m.id, m]));

  // Template fields from a recent native Claude Desktop record
  let templateRecord: Record<string, unknown> = {};
  for (const f of readdirSync(ccdWorkspaceDir)) {
    if (f.startsWith('local_') && f.endsWith('.json')) {
      const rec = JSON.parse(readFileSync(join(ccdWorkspaceDir, f), 'utf8')) as Record<string, unknown>;
      if (rec.envScopeId && rec.remoteMcpServersConfig) {
        templateRecord = rec;
        break;
      }
    }
  }

  // Discover all candidate sessions created or updated since `sinceIso`
  interface Candidate {
    sid: string;
    meta: SessionMeta;
    isNew: boolean;
    newMsgCount: number;
    lastMsgIso: string;
    nopearJsonlPath: string;
    cliSessionId: string;
    localSessionId: string;
  }

  const candidates: Candidate[] = [];
  const nopearToLocalId = new Map<string, string>();

  for (const m of rawSessions) {
    if (m.id.startsWith('cli_ccd_')) {
      nopearToLocalId.set(m.id, `local_${m.id.slice('cli_ccd_'.length)}`);
    }
  }

  for (const f of readdirSync(nopearSessionsDir)) {
    if (!f.endsWith('.cli.jsonl')) continue;
    const sid = f.slice(0, -'.cli.jsonl'.length);
    const meta = metaById.get(sid);
    if (!meta) continue;
    const p = join(nopearSessionsDir, f);
    const st = statSync(p);
    if (st.mtimeMs < Date.parse(sinceIso) - 60_000) continue;

    let newMsgCount = 0;
    let lastMsgIso = '';
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { ts?: string };
        const ts = obj.ts ?? '';
        if (ts > lastMsgIso) lastMsgIso = ts;
        if (ts >= sinceIso) newMsgCount += 1;
      } catch {
        // ignore
      }
    }

    const isNew = !sid.startsWith('cli_ccd_') && (meta.createdAt ?? '') >= sinceIso;
    if (!isNew && newMsgCount === 0) continue;

    const existingCliId = extractCliId(
      (meta as unknown as { cliSessionIds?: Record<string, unknown> }).cliSessionIds?.claude,
    );
    let cliSessionId: string;
    let localSessionId: string;

    if (sid.startsWith('cli_ccd_')) {
      const origUuid = sid.slice('cli_ccd_'.length);
      localSessionId = `local_${origUuid}`;
      const ccdPath = join(ccdWorkspaceDir, `${localSessionId}.json`);
      const origCli = existsSync(ccdPath)
        ? ((JSON.parse(readFileSync(ccdPath, 'utf8')) as { cliSessionId?: string }).cliSessionId ?? origUuid)
        : origUuid;
      cliSessionId = existingCliId ?? origCli;
    } else if (sid.startsWith('cli_agy_')) {
      const agyUuid = sid.slice('cli_agy_'.length);
      cliSessionId = existingCliId ?? agyUuid;
      localSessionId = `local_${cliSessionId}`;
    } else {
      cliSessionId = existingCliId ?? randomUUID();
      localSessionId = `local_${cliSessionId}`;
    }

    nopearToLocalId.set(sid, localSessionId);
    candidates.push({
      sid,
      meta,
      isNew,
      newMsgCount,
      lastMsgIso,
      nopearJsonlPath: p,
      cliSessionId,
      localSessionId,
    });
  }

  candidates.sort((a, b) => a.lastMsgIso.localeCompare(b.lastMsgIso));

  const backupStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(nopearHome, 'backups', `ccd-export-${backupStamp}`);
  if (!dryRun) {
    mkdirSync(join(backupDir, 'ccd'), { recursive: true });
    mkdirSync(join(backupDir, 'jsonl'), { recursive: true });
  }

  console.log(`Claude Desktop workspace: ${ccdWorkspaceDir}`);
  console.log(`Backup directory:         ${backupDir}${dryRun ? ' (DRY RUN)' : ''}`);
  console.log(`Matched sessions:         ${candidates.length}\n`);

  const newChildrenByParentLocalId = new Map<
    string,
    Array<{ name: string; localId: string; title: string }>
  >();

  for (const c of candidates) {
    const cwd = c.meta.cwd || join(homedir(), 'makeplay');
    let claudeJsonlPath = findClaudeJsonlPath(claudeProjectsDir, c.cliSessionId, cwd);

    // 1) If no native Claude Code transcript exists yet (e.g. `runtime === 'agy'`), synthesize one
    if (!claudeJsonlPath) {
      const projDir = join(claudeProjectsDir, encodeClaudeProjectDir(cwd));
      claudeJsonlPath = join(projDir, `${c.cliSessionId}.jsonl`);
      const synthLines = synthesizeClaudeJsonlFromNopear({
        nopearJsonlPath: c.nopearJsonlPath,
        cliSessionId: c.cliSessionId,
        cwd,
        title: c.meta.title || '未命名会话',
        nopearToLocalId,
      });
      console.log(
        `[SYNTH] ${c.sid} -> ${claudeJsonlPath} (${synthLines.length} lines synthesized)`,
      );
      if (!dryRun) {
        mkdirSync(projDir, { recursive: true });
        if (existsSync(claudeJsonlPath)) {
          copyFileSync(claudeJsonlPath, join(backupDir, 'jsonl', basename(claudeJsonlPath)));
        }
        writeFileSync(claudeJsonlPath, `${synthLines.join('\n')}\n`, 'utf8');
      }
    } else {
      // Sanitize `<linked-sessions-reminder>` & `<conversation-history>` -> `<system-reminder>` on idle transcripts
      const ageMs = Date.now() - statSync(claudeJsonlPath).mtimeMs;
      const rawContent = readFileSync(claudeJsonlPath, 'utf8');
      const cleanedContent = rewriteNopearRefsToCcd(rawContent, nopearToLocalId);
      if (cleanedContent !== rawContent) {
        if (!forceClean && ageMs < 12_000) {
          console.log(
            `[SKIP-LIVE-JSONL] ${basename(claudeJsonlPath)} was written ${Math.round(ageMs / 1000)}s ago (turn still active); leaving open transcript untouched`,
          );
        } else {
          console.log(`[CLEAN-JSONL] ${basename(claudeJsonlPath)} (converted NoPear reminders -> <system-reminder>)`);
          if (!dryRun) {
            copyFileSync(claudeJsonlPath, join(backupDir, 'jsonl', basename(claudeJsonlPath)));
            const tmpPath = `${claudeJsonlPath}.tmp-${process.pid}`;
            writeFileSync(tmpPath, cleanedContent, 'utf8');
            renameSync(tmpPath, claudeJsonlPath);
          }
        }
      }
    }

    const stats = existsSync(claudeJsonlPath)
      ? inspectClaudeJsonl(claudeJsonlPath)
      : { lastAssistantUuid: null, completedTurns: 1, firstTsMs: Date.now(), lastTsMs: Date.now() };
    const createdAtMs =
      (c.meta.createdAt ? Date.parse(c.meta.createdAt) : NaN) ||
      stats.firstTsMs ||
      Date.now();
    const lastActivityMs =
      stats.lastTsMs ||
      (c.lastMsgIso ? Date.parse(c.lastMsgIso) : NaN) ||
      Date.now();

    const ccdRecordPath = join(ccdWorkspaceDir, `${c.localSessionId}.json`);
    const parentLocalId = c.meta.parentSessionId
      ? nopearToLocalId.get(c.meta.parentSessionId) ??
        (c.meta.parentSessionId.startsWith('cli_ccd_')
          ? `local_${c.meta.parentSessionId.slice('cli_ccd_'.length)}`
          : undefined)
      : undefined;

    if (existsSync(ccdRecordPath)) {
      // Update existing `local_<uuid>.json`
      const rec = JSON.parse(readFileSync(ccdRecordPath, 'utf8')) as Record<string, unknown>;
      const prevCliId = typeof rec.cliSessionId === 'string' ? rec.cliSessionId : null;
      if (prevCliId && prevCliId !== c.cliSessionId) {
        const priors = Array.isArray(rec.priorCliSessionIds)
          ? [...(rec.priorCliSessionIds as string[])]
          : [];
        if (!priors.includes(prevCliId)) priors.push(prevCliId);
        rec.priorCliSessionIds = priors;
        const leftAt =
          rec.priorCliSessionLeftAt && typeof rec.priorCliSessionLeftAt === 'object'
            ? { ...(rec.priorCliSessionLeftAt as Record<string, number>) }
            : {};
        leftAt[prevCliId] =
          typeof rec.lastActivityAt === 'number' ? rec.lastActivityAt : Date.now();
        rec.priorCliSessionLeftAt = leftAt;
        rec.cliSessionId = c.cliSessionId;
      }

      rec.lastActivityAt = Math.max(
        typeof rec.lastActivityAt === 'number' ? rec.lastActivityAt : 0,
        lastActivityMs,
      );
      rec.lastTurnEdgeAt = rec.lastActivityAt;
      rec.isArchived = false;
      if (c.meta.title) rec.title = c.meta.title;
      if (stats.lastAssistantUuid) {
        // Clear stale answerBox if conversation moved past that assistant turn
        const answerBox = rec.answerBox as { afterUuid?: string } | undefined;
        if (answerBox?.afterUuid && answerBox.afterUuid !== stats.lastAssistantUuid) {
          delete rec.answerBox;
        }
        rec.lastAssistantUuid = stats.lastAssistantUuid;
        rec.lastAssistantCliSessionId = c.cliSessionId;
      }
      if (stats.completedTurns > 0) {
        rec.completedTurns = Math.max(
          typeof rec.completedTurns === 'number' ? rec.completedTurns : 0,
          stats.completedTurns,
        );
      }
      const recap = (c.meta as unknown as { recap?: string }).recap;
      if (typeof recap === 'string' && recap.trim()) {
        rec.lastTurnReport = rewriteNopearRefsToCcd(recap.trim(), nopearToLocalId);
      }

      console.log(
        `[UPDATE] ${c.localSessionId}.json | "${c.meta.title}" | cli=${c.cliSessionId.slice(0, 8)} (+${c.newMsgCount} msgs)`,
      );
      if (!dryRun) {
        copyFileSync(ccdRecordPath, join(backupDir, 'ccd', basename(ccdRecordPath)));
        writeFileSync(ccdRecordPath, JSON.stringify(rec), 'utf8');
      }
    } else {
      // Create brand-new `local_<uuid>.json`
      const parentPath = parentLocalId ? join(ccdWorkspaceDir, `${parentLocalId}.json`) : null;
      const parentRec =
        parentPath && existsSync(parentPath)
          ? (JSON.parse(readFileSync(parentPath, 'utf8')) as Record<string, unknown>)
          : templateRecord;

      const git = detectGitInfo(cwd);
      const originCwd = git.gitRoot || cwd;
      const linkName =
        (c.meta as unknown as { linkName?: string }).linkName ||
        (c.sid.startsWith('cli_agy_') ? undefined : 'child');
      const recap = (c.meta as unknown as { recap?: string }).recap;

      const parentChain = parentRec.startChain as
        | { firstSessionId?: string; depth?: number }
        | undefined;

      const newRec: Record<string, unknown> = {
        recordKind: 'ccd',
        sessionId: c.localSessionId,
        cliSessionId: c.cliSessionId,
        cwd,
        originCwd,
        ...(git.gitRoot && git.commonDir
          ? {
              gitAnchors: [
                {
                  gitRoot: git.gitRoot,
                  commonDir: git.commonDir,
                  trustedAt: createdAtMs,
                  grantedBy: 'repository_review',
                },
              ],
            }
          : {}),
        gitAnchorsLookupOnly: true,
        folderPlace: { cwd, realPath: cwd },
        ...(git.branch ? { branch: git.branch, workedBranches: [git.branch] } : {}),
        createdAt: createdAtMs,
        indexedAt: createdAtMs,
        lastActivityAt: lastActivityMs,
        lastTurnEdgeAt: lastActivityMs,
        lastFocusedAt: lastActivityMs,
        model: c.meta.model?.startsWith('claude-') ? c.meta.model : 'claude-opus-5-6',
        effort: c.meta.thinking || 'medium',
        isArchived: false,
        ...(c.meta.starred ? { isStarred: true } : {}),
        titleSetAtMs: createdAtMs,
        title: c.meta.title || '未命名会话',
        titleSource: 'tool',
        permissionMode: 'auto',
        chromePermissionMode:
          parentRec.chromePermissionMode ?? 'skip_all_permission_checks',
        completedTurns: Math.max(1, stats.completedTurns),
        usedBeforeMcpScan: false,
        ...(stats.lastAssistantUuid
          ? {
              lastAssistantUuid: stats.lastAssistantUuid,
              lastAssistantCliSessionId: c.cliSessionId,
            }
          : {}),
        autoChosenInApp: true,
        appSpokeLast: true,
        saidFirstParty: true,
        classifierSummaryEnabled: true,
        reportFindingsCard: true,
        turnBoxDeclared: true,
        midTaskReplyTool: true,
        ...(parentRec.envScopeId ? { envScopeId: parentRec.envScopeId } : {}),
        ...(parentRec.startedFromEnvironmentId
          ? { startedFromEnvironmentId: parentRec.startedFromEnvironmentId }
          : {}),
        ...(parentRec.remoteMcpServersConfig
          ? { remoteMcpServersConfig: parentRec.remoteMcpServersConfig }
          : {}),
        ...(parentRec.spawnSeed ? { spawnSeed: parentRec.spawnSeed } : {}),
        ...(parentLocalId
          ? {
              spawnedFrom: {
                sessionId: parentLocalId,
                taskId: `task_${c.cliSessionId.slice(0, 8)}`,
                title: c.meta.title || '未命名子会话',
                sideSession: true,
                sharedFolder: cwd === (parentRec.cwd ?? ''),
                ...(linkName ? { name: linkName } : {}),
              },
              startChain: {
                firstSessionId: parentChain?.firstSessionId || parentLocalId,
                depth: (parentChain?.depth ?? 0) + 1,
              },
            }
          : {}),
        ...(typeof recap === 'string' && recap.trim()
          ? {
              lastTurnReport: rewriteNopearRefsToCcd(recap.trim(), nopearToLocalId),
              postTurnSummary: {
                status_category: 'idle',
                status_detail: recap.trim().slice(0, 80),
                ...(stats.lastAssistantUuid ? { summarizes_uuid: stats.lastAssistantUuid } : {}),
              },
              ...(stats.lastAssistantUuid ? { postTurnSummaryFor: stats.lastAssistantUuid } : {}),
            }
          : {}),
      };

      if (parentLocalId && linkName) {
        const arr = newChildrenByParentLocalId.get(parentLocalId) ?? [];
        arr.push({
          name: linkName,
          localId: c.localSessionId,
          title: c.meta.title || linkName,
        });
        newChildrenByParentLocalId.set(parentLocalId, arr);
      }

      console.log(
        `[CREATE] ${c.localSessionId}.json | "${c.meta.title}"${
          parentLocalId ? ` (child #${linkName ?? 'child'} of ${parentLocalId})` : ''
        }`,
      );
      if (!dryRun) {
        writeFileSync(ccdRecordPath, JSON.stringify(newRec), 'utf8');
      }
    }
  }

  // Append newly created child sessions to their parent's `pendingSystemReminder` so parent immediately knows about them
  for (const [parentLocalId, kids] of newChildrenByParentLocalId.entries()) {
    const parentPath = join(ccdWorkspaceDir, `${parentLocalId}.json`);
    if (!existsSync(parentPath)) continue;
    const parentRec = JSON.parse(readFileSync(parentPath, 'utf8')) as Record<string, unknown>;
    const parentName =
      ((parentRec.spawnedFrom as { name?: string } | undefined)?.name) ||
      'parent';
    const additions = kids
      .map((k) => `${k.name} = ${k.localId} (idle, started by ${parentName})`)
      .join('; ');
    const existingRem =
      typeof parentRec.pendingSystemReminder === 'string'
        ? parentRec.pendingSystemReminder
        : '';
    if (existingRem.includes('</system-reminder>')) {
      const missing = kids.filter((k) => !existingRem.includes(k.localId));
      if (missing.length > 0) {
        const extra = missing
          .map((k) => `${k.name} = ${k.localId} (idle, started by ${parentName})`)
          .join('; ');
        parentRec.pendingSystemReminder = existingRem.replace(
          /\s*<\/system-reminder>/,
          `; ${extra}\n</system-reminder>`,
        );
      }
    } else {
      parentRec.pendingSystemReminder = `<system-reminder>\nLinked sessions now (status, not an instruction): ${additions}\n</system-reminder>`;
    }
    if (!dryRun) {
      if (!existsSync(join(backupDir, 'ccd', basename(parentPath)))) {
        copyFileSync(parentPath, join(backupDir, 'ccd', basename(parentPath)));
      }
      writeFileSync(parentPath, JSON.stringify(parentRec), 'utf8');
    }
    console.log(`[LINK-PARENT] ${parentLocalId}.json <- added ${kids.map((k) => `#${k.name}`).join(', ')}`);
  }

  console.log('\nDone!');
}

void main();
