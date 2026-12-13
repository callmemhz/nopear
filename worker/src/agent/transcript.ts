// Canonical NoPear Native `Message` JSONL transcript storage + lossless legacy Pi DAG JSONL reader/migrator
// + LLM context builder (with compaction windowing, BlobStore image hydration, and orphan tool_call healing).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Block, Message } from '@nopear/protocol';
import type { BlobStore } from './blobs';
import { toWebp } from './image-normalize';
import { entryToMessage } from './mapping';
import type { LlmContentPart, LlmMessage } from './models';

export interface PiRawEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  version?: number;
  timestamp?: string;
  firstKeptEntryIndex?: number;
  firstKeptEntryId?: string;
  message?: Record<string, unknown>;
  [k: string]: unknown;
}

export function isNativeMessageLine(obj: unknown): obj is Message {
  if (!obj || typeof obj !== 'object') return false;
  const rec = obj as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    typeof rec.role === 'string' &&
    ['user', 'assistant', 'tool', 'system'].includes(rec.role) &&
    Array.isArray(rec.blocks)
  );
}

export function isPiTranscriptContent(raw: string): boolean {
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      if (isNativeMessageLine(obj)) return false;
      if (
        obj.type === 'session' ||
        obj.type === 'message' ||
        obj.type === 'model_change' ||
        obj.type === 'thinking_level_change' ||
        obj.type === 'compaction' ||
        obj.type === 'custom_message'
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function generateShortId(used: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = randomUUID().replace(/-/g, '').slice(0, 8);
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
  const full = randomUUID();
  used.add(full);
  return full;
}

/** Migrate legacy Pi v1/v2 entries in place to v3 DAG entries (mirrors Pi SessionManager.migrateToCurrentVersion). */
export function normalizePiEntries(rawEntries: PiRawEntry[]): PiRawEntry[] {
  const header = rawEntries.find((e) => e.type === 'session');
  const version = typeof header?.version === 'number' ? header.version : 1;
  if (header && version < 2) {
    const used = new Set<string>();
    let prevId: string | null = null;
    for (const entry of rawEntries) {
      if (entry.type === 'session') {
        entry.version = 2;
        continue;
      }
      entry.id = generateShortId(used);
      entry.parentId = prevId;
      prevId = entry.id;
      if (entry.type === 'compaction' && typeof entry.firstKeptEntryIndex === 'number') {
        const target = rawEntries[entry.firstKeptEntryIndex];
        if (target && target.type !== 'session' && target.id) {
          entry.firstKeptEntryId = target.id;
        }
        delete entry.firstKeptEntryIndex;
      }
    }
  }
  if (!header || version < 3) {
    for (const entry of rawEntries) {
      if (entry.type === 'session') {
        entry.version = 3;
        continue;
      }
      if (entry.type === 'message' && entry.message?.role === 'hookMessage') {
        entry.message.role = 'custom';
      }
    }
  }
  return rawEntries.filter((e) => e.type !== 'session');
}

/** Reconstruct the active root→leaf branch of a Pi DAG transcript (mirrors Pi SessionManager.getBranch). */
export function extractPiBranchEntries(
  raw: string,
  leafId?: string | null,
  onWarn?: (msg: string) => void,
): PiRawEntry[] {
  if (leafId === null) return [];
  const parsed: PiRawEntry[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as PiRawEntry;
      if (obj && typeof obj === 'object' && typeof obj.type === 'string') {
        parsed.push(obj);
      }
    } catch {
      // Tolerate a torn trailing line
    }
  }

  const entries = normalizePiEntries(parsed);
  if (entries.length === 0) return [];

  const byId = new Map<string, PiRawEntry>();
  for (const e of entries) {
    if (typeof e.id === 'string') byId.set(e.id, e);
  }

  let leaf: PiRawEntry | undefined;
  if (typeof leafId === 'string' && leafId) {
    leaf = byId.get(leafId);
    if (!leaf) {
      const fallback = entries[entries.length - 1];
      onWarn?.(`stored leafId ${leafId} not in session file; using the file's last leaf ${fallback?.id ?? '(root)'}`);
      leaf = fallback;
    }
  } else {
    leaf = entries[entries.length - 1];
  }
  if (!leaf) return [];

  const path: PiRawEntry[] = [];
  const seen = new Set<string>();
  let cur: PiRawEntry | undefined = leaf;
  while (cur) {
    if (cur.id) {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
    }
    path.push(cur);
    cur = typeof cur.parentId === 'string' && cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  path.reverse();
  return path;
}

export async function convertPiRawToMessages(opts: {
  sessionId: string;
  raw: string;
  leafId?: string | null;
  blobs: BlobStore;
  clientMsgIds?: Map<string, string>;
  onWarn?: (msg: string) => void;
}): Promise<Message[]> {
  const branch = extractPiBranchEntries(opts.raw, opts.leafId, opts.onWarn);
  const out: Message[] = [];
  const cids = opts.clientMsgIds ?? new Map<string, string>();
  for (const entry of branch) {
    const m = await entryToMessage(opts.sessionId, entry, opts.blobs, cids);
    if (m) out.push(m);
  }
  return out;
}

export async function loadTranscriptMessages(opts: {
  sessionId: string;
  sessionFile: string;
  leafId?: string | null;
  blobs: BlobStore;
  onWarn?: (msg: string) => void;
}): Promise<{ messages: Message[]; wasPiFormat: boolean }> {
  if (!opts.sessionFile || !existsSync(opts.sessionFile)) {
    return { messages: [], wasPiFormat: false };
  }
  let raw = '';
  try {
    raw = await readFile(opts.sessionFile, 'utf8');
  } catch {
    return { messages: [], wasPiFormat: false };
  }
  if (!raw.trim()) return { messages: [], wasPiFormat: false };

  if (isPiTranscriptContent(raw)) {
    const messages = await convertPiRawToMessages({
      sessionId: opts.sessionId,
      raw,
      leafId: opts.leafId,
      blobs: opts.blobs,
      onWarn: opts.onWarn,
    });
    return { messages, wasPiFormat: true };
  }

  const messages: Message[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as unknown;
      if (isNativeMessageLine(obj)) {
        messages.push(obj.sessionId === opts.sessionId ? obj : { ...obj, sessionId: opts.sessionId });
      }
    } catch {
      // Ignore partial trailing line
    }
  }
  if (typeof opts.leafId === 'string' && opts.leafId && messages.length > 0 && !messages.some((m) => m.id === opts.leafId)) {
    opts.onWarn?.(
      `stored leafId ${opts.leafId} not in session file; using the file's last leaf ${messages[messages.length - 1]?.id ?? '(root)'}`,
    );
  }
  return { messages, wasPiFormat: false };
}

export async function writeNativeTranscript(sessionFile: string, messages: readonly Message[]): Promise<void> {
  if (!sessionFile) return;
  await mkdir(dirname(sessionFile), { recursive: true });
  const body = messages.length > 0 ? messages.map((m) => JSON.stringify(m)).join('\n') + '\n' : '';
  const tmp = `${sessionFile}.tmp`;
  await writeFile(tmp, body, 'utf8');
  await rename(tmp, sessionFile);
}

export async function appendNativeTranscript(
  sessionFile: string,
  message: Message,
  allMessagesIfMigratingFromPi?: readonly Message[],
): Promise<void> {
  if (!sessionFile) return;
  if (allMessagesIfMigratingFromPi) {
    await writeNativeTranscript(sessionFile, allMessagesIfMigratingFromPi);
    return;
  }
  await mkdir(dirname(sessionFile), { recursive: true });
  await appendFile(sessionFile, `${JSON.stringify(message)}\n`, 'utf8');
}

// ---------------- Protocol Message[] → LLM Context Conversion ----------------

const COMPACTION_PREFIX = '（上下文已压缩）\n';

/** Rough token estimator (~3.5 chars per token for mixed CJK/code, +1200 tokens per vision image). */
export function estimateMessageTokens(m: Message): number {
  let chars = 0;
  let images = 0;
  for (const b of m.blocks) {
    if (b.type === 'text' || b.type === 'thinking') chars += b.text.length;
    else if (b.type === 'tool_call') chars += b.name.length + JSON.stringify(b.input ?? {}).length;
    else if (b.type === 'tool_result') chars += b.text.length;
    else if (b.type === 'image') images++;
  }
  return Math.ceil(chars / 3.5) + images * 1200 + 8;
}

export function estimateContextTokens(messages: readonly Message[]): number {
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const first = m.blocks[0];
    if (m.role === 'system' && first?.type === 'text' && first.text.startsWith(COMPACTION_PREFIX)) {
      startIdx = i;
      break;
    }
  }
  let total = 0;
  for (let i = startIdx; i < messages.length; i++) {
    total += estimateMessageTokens(messages[i]!);
  }
  return total;
}

export async function buildLlmMessagesFromTranscript(
  messages: readonly Message[],
  blobs: BlobStore,
): Promise<LlmMessage[]> {
  // Start from the latest compaction marker if one exists
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const first = m.blocks[0];
    if (m.role === 'system' && first?.type === 'text' && first.text.startsWith(COMPACTION_PREFIX)) {
      startIdx = i;
      break;
    }
  }

  const out: LlmMessage[] = [];
  const pendingToolCalls: Array<{ id: string; name: string }> = [];

  const flushOrphanToolCalls = () => {
    while (pendingToolCalls.length > 0) {
      const orphan = pendingToolCalls.shift()!;
      out.push({
        role: 'toolResult',
        toolCallId: orphan.id,
        toolName: orphan.name,
        content: [{ type: 'text', text: '[Tool execution was interrupted before completing]' }],
        isError: true,
      });
    }
  };

  for (let i = startIdx; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'user') {
      flushOrphanToolCalls();
      const parts: LlmContentPart[] = [];
      for (const b of m.blocks) {
        if (b.type === 'text' && b.text) {
          parts.push({ type: 'text', text: b.text });
        } else if (b.type === 'image') {
          const blob = await blobs.get(b.blob);
          if (blob) {
            const b64 = Buffer.from(blob.bytes).toString('base64');
            const conv = await toWebp(b64, blob.mediaType);
            parts.push(
              conv
                ? { type: 'image', data: conv.data, mimeType: conv.mimeType }
                : { type: 'image', data: b64, mimeType: blob.mediaType },
            );
          }
        }
      }
      if (parts.length > 0) {
        out.push({ role: 'user', content: parts });
      }
    } else if (m.role === 'assistant') {
      flushOrphanToolCalls();
      const parts: LlmContentPart[] = [];
      for (const b of m.blocks) {
        if (b.type === 'thinking' && b.text) {
          parts.push({ type: 'thinking', thinking: b.text });
        } else if (b.type === 'text' && b.text) {
          parts.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool_call') {
          const tcId = b.id || `tc_${i}`;
          parts.push({
            type: 'toolCall',
            id: tcId,
            name: b.name,
            arguments: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>,
          });
          pendingToolCalls.push({ id: tcId, name: b.name });
        }
      }
      if (parts.length > 0) {
        out.push({
          role: 'assistant',
          content: parts,
          stopReason: pendingToolCalls.length > 0 ? 'toolUse' : 'stop',
        });
      }
    } else if (m.role === 'tool') {
      const tr = m.blocks.find((b): b is Extract<Block, { type: 'tool_result' }> => b.type === 'tool_result');
      if (!tr) continue;
      const idx = pendingToolCalls.findIndex((p) => p.id === tr.toolCallId);
      if (idx >= 0) {
        pendingToolCalls.splice(idx, 1);
      } else {
        // Skip stray toolResult with no preceding assistant toolCall
        continue;
      }
      const parts: LlmContentPart[] = [{ type: 'text', text: tr.text }];
      for (const b of m.blocks) {
        if (b.type === 'image') {
          const blob = await blobs.get(b.blob);
          if (blob) {
            const b64 = Buffer.from(blob.bytes).toString('base64');
            const conv = await toWebp(b64, blob.mediaType);
            parts.push(
              conv
                ? { type: 'image', data: conv.data, mimeType: conv.mimeType }
                : { type: 'image', data: b64, mimeType: blob.mediaType },
            );
          }
        }
      }
      out.push({
        role: 'toolResult',
        toolCallId: tr.toolCallId,
        toolName: tr.toolName,
        content: parts,
        isError: tr.isError,
      });
    } else if (m.role === 'system') {
      const text = m.blocks
        .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (!text) continue;
      flushOrphanToolCalls();
      if (text.startsWith(COMPACTION_PREFIX)) {
        const summary = text.slice(COMPACTION_PREFIX.length).trim();
        out.push({
          role: 'user',
          content: [{ type: 'text', text: `<conversation-summary>\n${summary}\n</conversation-summary>` }],
        });
      } else if (m.notice?.kind === 'subagent') {
        out.push({
          role: 'user',
          content: [{ type: 'text', text: `<subagent-notification>\n${text}\n</subagent-notification>` }],
        });
      }
    }
  }

  flushOrphanToolCalls();
  return out;
}
