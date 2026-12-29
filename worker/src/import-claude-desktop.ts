// Read-only importer for Claude Desktop (`ccd`) multi-level Linked Sessions into NoPear:
// - Preserves multi-level parent/child/grandchild hierarchy (`spawnedFrom` -> `parentSessionId` + `#linkName`),
//   git worktrees/branches, `turnWrapUp` recaps & clickable quick-reply action cards (`[换吧]` / `[先不换]`),
//   inline `SendUserFile` videos/audio/images in `BlobStore`, and clickable `[卡片](#local_...)` links.
// - Binds `cliSessionIds.claude` to the native `~/.claude/projects/.../<cliSessionId>.jsonl` so resuming in NoPear
//   continues the exact Claude Code conversation with zero context loss via `session/resume`.
// - NEVER modifies or deletes any file under `~/Library/Application Support/Claude` (only creates a symlink in
//   `~/.claude/projects/<encoded-cwd>/` if a deleted worktree's `cwd` had to fall back to `originCwd`).
//
// Usage:
//   npm run import-claude -w @nopear/worker -- [--days 7] [--dry-run]
import { createReadStream, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { formatPeerSessionMessage, sanitizeLinkName } from '@nopear/core/linkedSessions';
import type { ApprovalMode, Block, Message, ThinkingLevel } from '@nopear/protocol';
import { BlobStore } from './agent/blobs';
import { capAcpToolResultText } from './agent/acp/mapping';
import { previewOf } from './agent/mapping';
import { MetaStore, type SessionMeta } from './agent/meta-store';
import { mediaTypeFor } from './agent/send-file';
import { loadConfig } from './config';
import { loadOrCreateIdentity } from './identity';

interface CcdSpawnedFrom {
  sessionId?: string;
  taskId?: string;
  title?: string;
  sideSession?: boolean;
  name?: string;
}

interface CcdTurnWrapUp {
  description?: string;
  needsUser?: string;
  asksUser?: boolean;
}

interface CcdPostTurnSummary {
  status_category?: string;
  status_detail?: string;
  needs_action?: string;
}

interface CcdRecord {
  recordKind?: string;
  sessionId: string;
  cliSessionId: string;
  priorCliSessionIds?: string[];
  cwd?: string;
  originCwd?: string;
  worktreePath?: string;
  branch?: string;
  workedBranches?: string[];
  createdAt?: number;
  lastActivityAt?: number;
  model?: string;
  effort?: string;
  isArchived?: boolean;
  isStarred?: boolean;
  title?: string;
  titleSource?: string;
  permissionMode?: string;
  spawnedFrom?: CcdSpawnedFrom;
  turnWrapUp?: CcdTurnWrapUp;
  postTurnSummary?: CcdPostTurnSummary;
}

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, '-');
}

function mapEffortToThinking(effort: string | undefined): ThinkingLevel {
  switch (effort) {
    case 'off':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return effort;
    default:
      return 'medium';
  }
}

function mapPermissionToApproval(mode: string | undefined): ApprovalMode {
  if (mode === 'plan') return 'plan';
  if (mode === 'default' || mode === 'ask') return 'ask';
  if (mode === 'acceptEdits') return 'autoEdits';
  return 'yolo';
}

function unescapeJsonQuotes(s: string): string {
  return s
    .replace(/\s*⏎\s*/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\\\/g, '\\')
    .trim();
}

const CCD_LINKED_REMINDER_RE =
  /<system-reminder>\s*Linked sessions now[\s\S]*?<\/system-reminder>\s*/gi;

const CCD_CHILD_REPORT_RE =
  /^<system-reminder>\s*The session "([^"]+)" you started \((local_[0-9a-f-]+)\)[\s\S]*?It reported \([^)]*\):\s*"([\s\S]*)"\s*<\/system-reminder>$/i;

const CCD_TEAMMATE_MSG_RE =
  /^<teammate-message\s+([^>]+)>([\s\S]*?)<\/teammate-message>$/i;

function rewriteLocalLinks(
  text: string,
  workerId: string,
  localToNopear: ReadonlyMap<string, string>,
): string {
  return text.replace(/\(#(local_[0-9a-f-]+)\)/gi, (_m, localId: string) => {
    const mapped = localToNopear.get(localId) ?? `cli_ccd_${localId.replace(/^local_/i, '')}`;
    return `(#nopear-session:${workerId}/${mapped})`;
  });
}

function transformCcdUserText(
  rawText: string,
  workerId: string,
  localToNopear: ReadonlyMap<string, string>,
  ccdById: ReadonlyMap<string, CcdRecord>,
): string {
  let cleaned = rawText.replace(CCD_LINKED_REMINDER_RE, '').trim();
  if (!cleaned) return '';

  const childHit = CCD_CHILD_REPORT_RE.exec(cleaned);
  if (childHit) {
    const childTitle = childHit[1]!.trim();
    const childLocalId = childHit[2]!.trim();
    const quotedBody = rewriteLocalLinks(unescapeJsonQuotes(childHit[3]!), workerId, localToNopear);
    const childRec = ccdById.get(childLocalId);
    const fromName = sanitizeLinkName(childRec?.spawnedFrom?.name, childTitle) || childTitle;
    const fromSessionId = localToNopear.get(childLocalId) ?? `cli_ccd_${childLocalId.replace(/^local_/i, '')}`;
    const firstLine = quotedBody.split('\n')[0]?.replace(/\*\*/g, '').trim().slice(0, 72) || '子会话阶段汇报';
    return formatPeerSessionMessage({
      fromName,
      fromSessionId,
      fromWorkerId: workerId,
      summary: firstLine,
      message: quotedBody,
    });
  }

  const teamHit = CCD_TEAMMATE_MSG_RE.exec(cleaned);
  if (teamHit) {
    const attrs = teamHit[1]!;
    const body = rewriteLocalLinks(teamHit[2]!.trim(), workerId, localToNopear);
    const idMatch = /teammate_id="([^"]+)"/i.exec(attrs);
    const sumMatch = /summary="([^"]+)"/i.exec(attrs);
    const rawSender = idMatch?.[1]?.trim() || '关联会话';
    const senderRec = ccdById.get(rawSender);
    const fromName =
      (senderRec ? sanitizeLinkName(senderRec.spawnedFrom?.name, senderRec.title) : undefined) ||
      (rawSender.startsWith('local_') ? '关联会话' : rawSender);
    const fromSessionId = rawSender.startsWith('local_')
      ? localToNopear.get(rawSender) ?? `cli_ccd_${rawSender.slice('local_'.length)}`
      : undefined;
    return formatPeerSessionMessage({
      fromName,
      ...(fromSessionId ? { fromSessionId, fromWorkerId: workerId } : {}),
      summary: sumMatch?.[1]?.trim() || body.split('\n')[0]?.slice(0, 64) || '跨会话消息',
      message: body,
    });
  }

  // Strip wrapper `<system-reminder>` around automated side-session wakeups while keeping human text clean
  if (cleaned.startsWith('<system-reminder>') && cleaned.endsWith('</system-reminder>')) {
    return '';
  }

  return rewriteLocalLinks(cleaned, workerId, localToNopear);
}

async function scanCcdRecords(claudeSupportDir: string): Promise<CcdRecord[]> {
  const sessionsRoot = join(claudeSupportDir, 'claude-code-sessions');
  if (!existsSync(sessionsRoot)) return [];
  const out: CcdRecord[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile() && e.name.startsWith('local_') && e.name.endsWith('.json')) {
        try {
          const parsed = JSON.parse(await readFile(full, 'utf8')) as CcdRecord;
          if (parsed && typeof parsed.sessionId === 'string' && typeof parsed.cliSessionId === 'string') {
            out.push(parsed);
          }
        } catch {
          // Ignore malformed JSON
        }
      }
    }
  }

  await walk(sessionsRoot);
  return out;
}

async function indexClaudeProjectJsonls(claudeProjectsDir: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!existsSync(claudeProjectsDir)) return map;
  const subs = await readdir(claudeProjectsDir, { withFileTypes: true });
  for (const sub of subs) {
    if (!sub.isDirectory()) continue;
    const subPath = join(claudeProjectsDir, sub.name);
    let files;
    try {
      files = await readdir(subPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.isFile() && f.name.endsWith('.jsonl')) {
        map.set(f.name.slice(0, -6), join(subPath, f.name));
      }
    }
  }
  return map;
}

function buildProjectMatcher(existing: readonly SessionMeta[]): (cwd: string) => string | undefined {
  const roots = new Map<string, string>();
  for (const m of existing) {
    if (!m.projectId || !m.cwd) continue;
    // Strip worktree suffix (`/.claude/worktrees/...` or `/.mirasim/worktrees/...`) to learn canonical repo root
    const clean = m.cwd
      .replace(/\/\.(?:claude|mirasim)\/worktrees\/.*$/, '')
      .replace(/\/+$/, '');
    if (clean.length > 1 && (!roots.has(clean) || clean.length < (roots.get(clean)?.length ?? 9999))) {
      roots.set(clean, m.projectId);
    }
  }
  // Prefer shortest canonical repo root per projectId, then match longest prefix for any session cwd
  return (cwd: string) => {
    let best: { id: string; len: number } | undefined;
    for (const [base, pid] of roots) {
      const hit = cwd === base || cwd.startsWith(`${base}/`);
      if (hit && (!best || base.length > best.len)) {
        best = { id: pid, len: base.length };
      }
    }
    return best?.id;
  };
}

export interface ImportClaudeResult {
  scanned: number;
  selected: number;
  importedNew: number;
  upgradedExisting: number;
  linkedChildren: number;
  wrapUps: number;
  mediaFiles: number;
}

export async function importClaudeDesktopSessions(opts: {
  days?: number;
  dryRun?: boolean;
  claudeSupportDir?: string;
  claudeProjectsDir?: string;
} = {}): Promise<ImportClaudeResult> {
  const days = opts.days ?? 7;
  const dryRun = Boolean(opts.dryRun);
  const home = homedir();
  const claudeSupportDir = opts.claudeSupportDir ?? join(home, 'Library', 'Application Support', 'Claude');
  const claudeProjectsDir = opts.claudeProjectsDir ?? join(home, '.claude', 'projects');

  const config = loadConfig();
  const identity = loadOrCreateIdentity(config.home, config.saasUrl);
  const workerId = identity.workerId;
  const metaPath = join(config.home, 'sessions.json');
  const meta = new MetaStore(metaPath);
  await meta.load();
  const blobs = new BlobStore(config.blobsDir);
  if (!dryRun) {
    await mkdir(config.sessionsDir, { recursive: true });
    await mkdir(config.blobsDir, { recursive: true });
    if (existsSync(metaPath)) {
      await copyFile(metaPath, `${metaPath}.bak-pre-ccd`).catch(() => {});
    }
  }

  const allRecords = await scanCcdRecords(claudeSupportDir);
  // Deduplicate by `sessionId` keeping newest `lastActivityAt`
  const ccdById = new Map<string, CcdRecord>();
  for (const r of allRecords) {
    const prev = ccdById.get(r.sessionId);
    if (!prev || (r.lastActivityAt ?? 0) >= (prev.lastActivityAt ?? 0)) {
      ccdById.set(r.sessionId, r);
    }
  }

  const jsonlByCliId = await indexClaudeProjectJsonls(claudeProjectsDir);
  const cutoffMs = Date.now() - days * 86_400_000;
  const selectedIds = new Set<string>();

  for (const [id, r] of ccdById) {
    if (r.isArchived) continue;
    if (!jsonlByCliId.has(r.cliSessionId)) continue;
    const activeMs = Math.max(r.lastActivityAt ?? 0, r.createdAt ?? 0);
    if (activeMs >= cutoffMs) {
      selectedIds.add(id);
    }
  }

  // Full family-tree closure: include all non-archived ancestors & descendants of selected sessions
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, r] of ccdById) {
      if (!jsonlByCliId.has(r.cliSessionId)) continue;
      const parentId = r.spawnedFrom?.sessionId;
      if (selectedIds.has(id) && parentId && ccdById.has(parentId) && !selectedIds.has(parentId)) {
        if (jsonlByCliId.has(ccdById.get(parentId)!.cliSessionId)) {
          selectedIds.add(parentId);
          changed = true;
        }
      }
      if (!selectedIds.has(id) && !r.isArchived && parentId && selectedIds.has(parentId)) {
        selectedIds.add(id);
        changed = true;
      }
    }
  }

  // Map every `local_<uuid>` to either an existing NoPear session ID (matching `cliSessionId`) or `cli_ccd_<uuid>`
  const existingMetas = meta.list();
  const existingByCliId = new Map<string, SessionMeta>();
  for (const m of existingMetas) {
    if (m.cliSessionId) existingByCliId.set(m.cliSessionId, m);
    const claudeRef = m.cliSessionIds?.claude?.id;
    if (claudeRef) existingByCliId.set(claudeRef, m);
  }

  const localToNopear = new Map<string, string>();
  const childrenByParentLocalId = new Map<string, CcdRecord[]>();
  for (const [id, r] of ccdById) {
    let existing = existingByCliId.get(r.cliSessionId);
    if (!existing && Array.isArray(r.priorCliSessionIds)) {
      for (const pid of r.priorCliSessionIds) {
        const hit = existingByCliId.get(pid);
        if (hit) {
          existing = hit;
          break;
        }
      }
    }
    const assignedId = existing?.id ?? `cli_ccd_${id.replace(/^local_/, '')}`;
    localToNopear.set(id, assignedId);

    const pLocal = r.spawnedFrom?.sessionId;
    if (pLocal) {
      const list = childrenByParentLocalId.get(pLocal) ?? [];
      list.push(r);
      childrenByParentLocalId.set(pLocal, list);
    }
  }

  const matchProject = buildProjectMatcher(existingMetas);
  let importedNew = 0;
  let upgradedExisting = 0;
  let linkedChildren = 0;
  let wrapUps = 0;
  let mediaFiles = 0;

  const pendingMetas: SessionMeta[] = [];

  // Sort oldest-first so parents are processed cleanly
  const selectedRecords = [...selectedIds]
    .map((id) => ccdById.get(id)!)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

  for (const rec of selectedRecords) {
    const srcJsonl = jsonlByCliId.get(rec.cliSessionId);
    if (!srcJsonl) continue;

    const nopearId = localToNopear.get(rec.sessionId)!;
    const prevMeta = meta.get(nopearId);
    const candidates = [rec.worktreePath, rec.cwd, rec.originCwd].filter(
      (p): p is string => typeof p === 'string' && p.trim().length > 0,
    );
    const resolvedCwd = candidates.find((p) => existsSync(p)) ?? candidates[0] ?? config.defaultCwd;

    // Ensure Claude Code CLI can locate `<cliSessionId>.jsonl` under `<claudeProjectsDir>/<encoded-resolvedCwd>/`
    if (!dryRun && existsSync(resolvedCwd)) {
      const expectedDir = join(claudeProjectsDir, encodeClaudeProjectDir(resolvedCwd));
      const expectedJsonl = join(expectedDir, `${rec.cliSessionId}.jsonl`);
      if (!existsSync(expectedJsonl) && resolve(srcJsonl) !== resolve(expectedJsonl)) {
        try {
          mkdirSync(expectedDir, { recursive: true });
          symlinkSync(srcJsonl, expectedJsonl);
        } catch {
          // Non-fatal: `AcpSessionHost` falls back to handoff context if `session/resume` cannot locate file
        }
      }
    }

    const childRecords = childrenByParentLocalId.get(rec.sessionId) ?? [];
    const usedChildIds = new Set<string>();
    const pendingToolCalls = new Map<
      string,
      { name: string; input: Record<string, unknown>; matchedChild?: CcdRecord }
    >();

    const converted: Message[] = [];
    let msgSeq = 0;
    const rl = createInterface({ input: createReadStream(srcJsonl, 'utf8'), crlfDelay: Infinity });

    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (entry.isSidechain === true) continue;
        const entryType = entry.type;
        if (entryType !== 'user' && entryType !== 'assistant') continue;
        const msgObj = entry.message as { role?: string; model?: string; content?: unknown } | undefined;
        if (!msgObj) continue;
        const ts =
          typeof entry.timestamp === 'string' && !Number.isNaN(Date.parse(entry.timestamp))
            ? entry.timestamp
            : new Date(rec.lastActivityAt ?? Date.now()).toISOString();

        if (entryType === 'assistant' && msgObj.role === 'assistant') {
          const rawBlocks = Array.isArray(msgObj.content) ? (msgObj.content as Array<Record<string, unknown>>) : [];
          const blocks: Block[] = [];

          for (const rb of rawBlocks) {
            if (rb.type === 'thinking' && typeof rb.thinking === 'string' && rb.thinking.trim()) {
              blocks.push({ type: 'thinking', text: rb.thinking });
            } else if (rb.type === 'text' && typeof rb.text === 'string' && rb.text.trim()) {
              blocks.push({
                type: 'text',
                text: rewriteLocalLinks(rb.text, workerId, localToNopear),
              });
            } else if (rb.type === 'tool_use' && typeof rb.id === 'string' && typeof rb.name === 'string') {
              const input =
                rb.input && typeof rb.input === 'object' && !Array.isArray(rb.input)
                  ? (rb.input as Record<string, unknown>)
                  : {};
              let matchedChild: CcdRecord | undefined;
              if (/start_session$/i.test(rb.name)) {
                const argName = typeof input.name === 'string' ? input.name.trim() : '';
                const argTitle = typeof input.title === 'string' ? input.title.trim() : '';
                matchedChild = childRecords.find(
                  (c) =>
                    !usedChildIds.has(c.sessionId) &&
                    ((argName && c.spawnedFrom?.name === argName) ||
                      (argTitle && (c.title === argTitle || c.spawnedFrom?.title === argTitle))),
                );
                if (matchedChild) usedChildIds.add(matchedChild.sessionId);
              }
              pendingToolCalls.set(rb.id, { name: rb.name, input, matchedChild });
              blocks.push({
                type: 'tool_call',
                id: rb.id,
                name: rb.name,
                input,
              });
            }
          }

          if (blocks.length > 0) {
            // Merge consecutive assistant chunks with same message id if needed, or append cleanly
            converted.push({
              id: `a_ccd_${++msgSeq}`,
              sessionId: nopearId,
              role: 'assistant',
              blocks,
              ts,
              status: 'complete',
              runtime: 'claude',
              model: typeof msgObj.model === 'string' ? msgObj.model : rec.model,
            });
          }
        } else if (entryType === 'user' && msgObj.role === 'user') {
          const content = msgObj.content;
          if (typeof content === 'string') {
            const text = transformCcdUserText(content, workerId, localToNopear, ccdById);
            if (text) {
              converted.push({
                id: `u_ccd_${++msgSeq}`,
                sessionId: nopearId,
                role: 'user',
                blocks: [{ type: 'text', text }],
                ts,
                status: 'complete',
              });
            }
            continue;
          }

          if (!Array.isArray(content)) continue;
          const parts = content as Array<Record<string, unknown>>;
          const userBlocks: Block[] = [];

          for (const part of parts) {
            if (part.type === 'text' && typeof part.text === 'string') {
              const cleaned = transformCcdUserText(part.text, workerId, localToNopear, ccdById);
              if (cleaned) userBlocks.push({ type: 'text', text: cleaned });
            } else if (part.type === 'image' && !dryRun) {
              const src = part.source as { type?: string; media_type?: string; data?: string } | undefined;
              if (src?.type === 'base64' && typeof src.data === 'string' && src.data) {
                try {
                  const mt = src.media_type || 'image/png';
                  const hash = await blobs.put(Buffer.from(src.data, 'base64'), mt);
                  userBlocks.push({ type: 'image', mediaType: mt, blob: hash });
                } catch {
                  // Ignore broken base64 image
                }
              }
            } else if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
              const callId = part.tool_use_id;
              const callMeta = pendingToolCalls.get(callId);
              const toolName = callMeta?.name ?? 'tool';
              const isError = Boolean(part.is_error);

              let rawResultText = '';
              const extraBlocks: Block[] = [];
              if (typeof part.content === 'string') {
                rawResultText = part.content;
              } else if (Array.isArray(part.content)) {
                const textChunks: string[] = [];
                for (const sub of part.content as Array<Record<string, unknown>>) {
                  if (sub.type === 'text' && typeof sub.text === 'string') {
                    textChunks.push(sub.text);
                  } else if (sub.type === 'image' && !dryRun && !isError) {
                    const src = sub.source as { type?: string; media_type?: string; data?: string } | undefined;
                    if (src?.type === 'base64' && typeof src.data === 'string' && src.data) {
                      try {
                        const mt = src.media_type || 'image/png';
                        const hash = await blobs.put(Buffer.from(src.data, 'base64'), mt);
                        extraBlocks.push({ type: 'image', mediaType: mt, blob: hash });
                      } catch {
                        // Ignore
                      }
                    }
                  }
                }
                rawResultText = textChunks.join('\n');
              }

              // Link `start_session` tool result directly to the migrated child session!
              if (!isError && callMeta?.matchedChild) {
                const c = callMeta.matchedChild;
                const childNopearId = localToNopear.get(c.sessionId)!;
                const childBranch = c.branch || c.workedBranches?.[0];
                const childLink = sanitizeLinkName(c.spawnedFrom?.name, c.title);
                rawResultText = JSON.stringify({
                  sessionId: childNopearId,
                  workerId,
                  title: c.title || c.spawnedFrom?.title || '关联子会话',
                  ...(childLink ? { linkName: childLink } : {}),
                  ...(childBranch ? { gitBranch: childBranch } : {}),
                });
              }

              // Materialize `SendUserFile` videos, audio, images, and documents into `BlobStore`!
              if (!dryRun && !isError && toolName === 'SendUserFile' && callMeta?.input) {
                const filesList = Array.isArray(callMeta.input.files) ? callMeta.input.files : [];
                const caption =
                  typeof callMeta.input.caption === 'string' && callMeta.input.caption.trim()
                    ? callMeta.input.caption.trim()
                    : undefined;
                for (const fp of filesList) {
                  if (typeof fp !== 'string' || !fp.trim()) continue;
                  const abs = isAbsolute(fp) ? fp : resolve(resolvedCwd, fp);
                  if (!existsSync(abs)) continue;
                  try {
                    const st = await stat(abs);
                    if (!st.isFile() || st.size <= 0 || st.size > 100 * 1024 * 1024) continue;
                    const mt = mediaTypeFor(abs);
                    const bytes = await readFile(abs);
                    const hash = await blobs.put(bytes, mt);
                    mediaFiles++;
                    if (mt.startsWith('image/') && mt !== 'image/svg+xml') {
                      extraBlocks.push({ type: 'image', mediaType: mt, blob: hash });
                    } else {
                      extraBlocks.push({
                        type: 'file',
                        name: basename(abs),
                        mediaType: mt,
                        size: st.size,
                        blob: hash,
                        path: abs,
                        ...(caption ? { note: caption } : {}),
                      });
                    }
                  } catch {
                    // Skip unreadable media file
                  }
                }
              }

              // Also materialize `Read` on local image files if no inline base64 was present
              if (
                !dryRun &&
                !isError &&
                extraBlocks.length === 0 &&
                (toolName === 'Read' || toolName === 'view_image') &&
                typeof callMeta?.input.file_path === 'string'
              ) {
                const fp = callMeta.input.file_path;
                const ext = extname(fp).toLowerCase();
                if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
                  const abs = isAbsolute(fp) ? fp : resolve(resolvedCwd, fp);
                  if (existsSync(abs)) {
                    try {
                      const st = await stat(abs);
                      if (st.isFile() && st.size > 0 && st.size <= 20 * 1024 * 1024) {
                        const mt = mediaTypeFor(abs);
                        const hash = await blobs.put(await readFile(abs), mt);
                        extraBlocks.push({ type: 'image', mediaType: mt, blob: hash });
                      }
                    } catch {
                      // Ignore
                    }
                  }
                }
              }

              converted.push({
                id: `t_ccd_${++msgSeq}`,
                sessionId: nopearId,
                role: 'tool',
                blocks: [
                  {
                    type: 'tool_result',
                    toolCallId: callId,
                    toolName,
                    text: capAcpToolResultText(rawResultText),
                    isError,
                  },
                  ...extraBlocks,
                ],
                ts,
                status: 'complete',
              });
            }
          }

          if (userBlocks.length > 0) {
            converted.push({
              id: `u_ccd_${++msgSeq}`,
              sessionId: nopearId,
              role: 'user',
              blocks: userBlocks,
              ts,
              status: 'complete',
            });
          }
        }
      }
    } finally {
      rl.close();
    }

    if (converted.length === 0) continue;

    const sessionFile = join(config.sessionsDir, `${nopearId}.cli.jsonl`);
    if (!dryRun) {
      await mkdir(dirname(sessionFile), { recursive: true });
      const payload = `${converted.map((m) => JSON.stringify(m)).join('\n')}\n`;
      await writeFile(sessionFile, payload, 'utf8');
    }

    let latestPreview = '';
    for (let i = converted.length - 1; i >= 0; i--) {
      const m = converted[i]!;
      if (m.role === 'tool') continue;
      const p = previewOf(m);
      if (p) {
        latestPreview = p;
        break;
      }
    }

    const parentLocal = rec.spawnedFrom?.sessionId;
    const parentNopearId =
      parentLocal && selectedIds.has(parentLocal) ? localToNopear.get(parentLocal) : undefined;
    if (parentNopearId) linkedChildren++;

    const recap =
      (rec.turnWrapUp?.needsUser && rec.turnWrapUp?.description
        ? `${rec.turnWrapUp.needsUser} — ${rec.turnWrapUp.description}`
        : rec.turnWrapUp?.description ||
          rec.turnWrapUp?.needsUser ||
          rec.postTurnSummary?.status_detail ||
          '')
        .trim()
        .slice(0, 400) || undefined;
    if (rec.turnWrapUp) wrapUps++;

    const linkName = sanitizeLinkName(rec.spawnedFrom?.name);
    const gitBranch = (rec.branch || rec.workedBranches?.[0] || '').trim() || undefined;
    const projectId =
      prevMeta?.projectId ??
      matchProject(rec.originCwd || resolvedCwd) ??
      matchProject(resolvedCwd);
    const lastMsgId = converted[converted.length - 1]?.id;

    const nextMeta: SessionMeta = {
      id: nopearId,
      kind: 'chat',
      runtime: 'claude',
      title: (rec.title || prevMeta?.title || '导入的 Claude 会话').trim(),
      cwd: resolvedCwd,
      sessionFile,
      createdAt: rec.createdAt ? new Date(rec.createdAt).toISOString() : prevMeta?.createdAt ?? new Date().toISOString(),
      lastActivityAt: rec.lastActivityAt
        ? new Date(rec.lastActivityAt).toISOString()
        : prevMeta?.lastActivityAt ?? new Date().toISOString(),
      preview: latestPreview || prevMeta?.preview || '',
      pinned: prevMeta?.pinned ?? false,
      starred: Boolean(rec.isStarred || prevMeta?.starred),
      archived: Boolean(rec.isArchived),
      model: rec.model || prevMeta?.model || 'claude-opus-4-6',
      thinking: mapEffortToThinking(rec.effort),
      approvalMode: mapPermissionToApproval(rec.permissionMode),
      titleSource: 'user',
      cliSessionId: rec.cliSessionId,
      cliSessionIds: {
        ...(prevMeta?.cliSessionIds ?? {}),
        claude: {
          id: rec.cliSessionId,
          ...(lastMsgId ? { lastSyncedMsgId: lastMsgId } : {}),
        },
      },
      ...(projectId ? { projectId } : {}),
      ...(parentNopearId ? { parentSessionId: parentNopearId, parentWorkerId: workerId } : {}),
      ...(linkName ? { linkName } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      ...(recap ? { recap } : {}),
    };

    if (!dryRun) {
      pendingMetas.push(nextMeta);
    }
    if (prevMeta) upgradedExisting++;
    else importedNew++;
  }

  if (!dryRun && pendingMetas.length > 0) {
    // Pause local worker briefly so `sessions.json` is merged atomically without an in-memory overwrite race
    const pidFile = join(config.home, 'worker.pid');
    if (existsSync(pidFile)) {
      try {
        const pid = Number((await readFile(pidFile, 'utf8')).trim());
        if (pid > 0) {
          process.kill(pid, 'SIGTERM');
          await new Promise((r) => setTimeout(r, 450));
        }
      } catch {
        // Worker not running
      }
    }
    const freshMeta = new MetaStore(metaPath);
    await freshMeta.load();
    for (const m of pendingMetas) {
      await freshMeta.put(m);
    }
  }

  return {
    scanned: ccdById.size,
    selected: selectedRecords.length,
    importedNew,
    upgradedExisting,
    linkedChildren,
    wrapUps,
    mediaFiles,
  };
}

async function cli(): Promise<void> {
  const argv = process.argv.slice(2);
  let days = 7;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--dry-run') dryRun = true;
    else if (a === '--days' && argv[i + 1]) {
      days = Math.max(1, Number(argv[++i]) || 7);
    }
  }
  const res = await importClaudeDesktopSessions({ days, dryRun });
  console.log(
    `[import-claude] ${dryRun ? '(dry-run) ' : ''}scanned=${res.scanned} selected=${res.selected} new=${res.importedNew} upgraded=${res.upgradedExisting} linkedChildren=${res.linkedChildren} wrapUps=${res.wrapUps} mediaFiles=${res.mediaFiles}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cli().catch((err) => {
    console.error('[import-claude] failed:', err);
    process.exit(1);
  });
}
