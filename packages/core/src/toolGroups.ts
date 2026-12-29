// Pure view-model for the message column: splits ViewItems into turns (user / system messages, or one assistant turn)
// and folds consecutive tool calls of an assistant turn into a single collapsible group.
// Files sent with send_file break the group and render as standalone cards.
import type { Block } from '@nopear/protocol';
import {
  parseLinkedSessionToolCall,
  parseWrapUpToolCall,
  sameLinkedSessionCard,
  sameWrapUpBox,
  type LinkedSessionCardModel,
  type WrapUpBoxModel,
} from './linkedSessions';
import type { ViewItem } from './timeline';

type ToolResult = Extract<Block, { type: 'tool_result' }>;
type ImageBlock = Extract<Block, { type: 'image' }>;
type FileBlock = Extract<Block, { type: 'file' }>;

export interface ToolEntry {
  kind: 'tool';
  key: string;
  name: string;
  input?: unknown;
  result?: ToolResult;
  progress?: string;
  images?: ImageBlock[];
  /** The owning assistant message is still streaming. */
  streaming: boolean;
}
export interface ThinkingEntry { kind: 'thinking'; key: string; text: string; streaming: boolean }
export type GroupEntry = ToolEntry | ThinkingEntry;

export type Segment =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'thinking'; key: string; text: string; streaming: boolean }
  | { kind: 'image'; key: string; block: ImageBlock }
  /** A file the agent sent (send_file): always standalone, never folded into a tool group. */
  | { kind: 'file'; key: string; block: FileBlock }
  /** An inline child session card / proposal card spawned via `session_start`: always standalone in chat. */
  | { kind: 'linked_session'; key: string; card: LinkedSessionCardModel }
  /** Turn wrap-up summary + quick-reply option buttons (`[换吧]` / `[先不换]`), rendered at the bottom of the turn. */
  | { kind: 'wrap_up'; key: string; box: WrapUpBoxModel }
  | { kind: 'tools'; key: string; entries: GroupEntry[] }
  | { kind: 'error'; key: string; text: string }
  | { kind: 'typing'; key: string };

export type Turn =
  | { kind: 'message'; key: string; item: ViewItem }
  | { kind: 'assistant'; key: string; segments: Segment[] };

export type ToolCategory = 'command' | 'read' | 'image' | 'edit' | 'search' | 'subagent' | 'other';

export function toolCategory(name: string): ToolCategory {
  const trimmed = name.trim();
  switch (trimmed) {
    case 'bash': case 'powershell': return 'command';
    case 'read': return 'read';
    case 'view_image': return 'image';
    case 'write': case 'edit': return 'edit';
    case 'grep': case 'find': case 'ls': return 'search';
    case 'subagent': return 'subagent';
    default:
      if (/^view[_ -]?image\b/i.test(trimmed)) return 'image';
      if (/^(?:file|read file)\s+.*\.(?:png|jpe?g|gif|webp)$/i.test(trimmed)) return 'image';
      return 'other';
  }
}

export type EntryState = 'ok' | 'error' | 'running' | 'pending';
/** Same rules as ToolCard; `live` (session running) turns a result-less call into running. */
export function entryState(e: ToolEntry, live = false): EntryState {
  if (e.result) return e.result.isError ? 'error' : 'ok';
  return e.progress !== undefined || e.streaming || live ? 'running' : 'pending';
}

const PHRASE: Record<ToolCategory, { verb: string; unit: string; noun: string }> = {
  command: { verb: '运行了', unit: '条', noun: '命令' },
  read: { verb: '读取了', unit: '个', noun: '文件' },
  image: { verb: '查看了', unit: '张', noun: '图片' },
  edit: { verb: '修改了', unit: '个', noun: '文件' },
  search: { verb: '搜索了', unit: '次', noun: '' },
  subagent: { verb: '启动了', unit: '个', noun: '子任务' },
  other: { verb: '调用了', unit: '个', noun: '工具' },
};

export interface ToolSummary { text: string; running: boolean; failed: number; count: number }

/** 「运行了 4 条命令（1 条失败），查看了 1 张图片」 — categories in order of first appearance; thinking entries ignored. */
export function summarizeTools(entries: GroupEntry[], live = false): ToolSummary {
  const order: ToolCategory[] = [];
  const counts = new Map<ToolCategory, { n: number; failed: number }>();
  let running = false;
  let failed = 0;
  let count = 0;
  for (const e of entries) {
    if (e.kind !== 'tool') continue;
    let c = toolCategory(e.name);
    if ((c === 'read' || c === 'other') && e.images && e.images.length > 0) {
      c = 'image';
    }
    let k = counts.get(c);
    if (!k) { k = { n: 0, failed: 0 }; counts.set(c, k); order.push(c); }
    k.n++; count++;
    const st = entryState(e, live);
    if (st === 'error') { k.failed++; failed++; }
    if (st === 'running') running = true;
  }
  const text = order.map((c) => {
    const { n, failed: f } = counts.get(c)!;
    const p = PHRASE[c];
    return `${p.verb} ${n} ${p.unit}${p.noun}${f ? `（${f} ${p.unit}失败）` : ''}`;
  }).join('，');
  return { text, running, failed, count };
}

/** Group turns: user/system messages stand alone; everything else between them forms one assistant turn. */
export function buildTurns(items: ViewItem[]): Turn[] {
  const turns: Turn[] = [];
  let turn: Extract<Turn, { kind: 'assistant' }> | null = null;
  let group: Extract<Segment, { kind: 'tools' }> | null = null;
  let held: ThinkingEntry[] = []; // thinking seen after a tool call: folded into the group if another tool call follows
  let pendingWrapUp: { key: string; box: WrapUpBoxModel } | null = null;

  const close = () => {
    if (turn) for (const t of held) turn.segments.push({ kind: 'thinking', key: t.key, text: t.text, streaming: t.streaming });
    held = [];
    group = null;
  };
  const finishTurn = () => {
    close();
    if (turn && pendingWrapUp) {
      turn.segments.push({ kind: 'wrap_up', key: pendingWrapUp.key, box: pendingWrapUp.box });
      pendingWrapUp = null;
    }
  };
  const push = (s: Segment) => { close(); turn!.segments.push(s); };
  const addTool = (e: ToolEntry) => {
    if (group) { group.entries.push(...held, e); held = []; return; }
    close();
    group = { kind: 'tools', key: e.key, entries: [e] };
    turn!.segments.push(group);
  };

  for (const it of items) {
    const m = it.message;
    if (m.role === 'user' || m.role === 'system') {
      finishTurn();
      turn = null;
      turns.push({ kind: 'message', key: m.id, item: it });
      continue;
    }
    if (!turn) { turn = { kind: 'assistant', key: m.id, segments: [] }; turns.push(turn); }
    const streaming = m.status === 'streaming';
    m.blocks.forEach((b, i) => {
      const key = `${m.id}:${i}`;
      switch (b.type) {
        case 'text':
          if (b.text.trim()) push({ kind: 'text', key, text: b.text });
          break;
        case 'thinking': {
          const th: ThinkingEntry = { kind: 'thinking', key, text: b.text, streaming: streaming && i === m.blocks.length - 1 };
          if (group) held.push(th);
          else turn!.segments.push({ kind: 'thinking', key, text: th.text, streaming: th.streaming });
          break;
        }
        case 'tool_call': {
          const r = it.results[b.id];
          const wrapUpBox = parseWrapUpToolCall(b.name, b.input, r?.isError);
          if (wrapUpBox) {
            pendingWrapUp = { key: `${key}:wrapup`, box: wrapUpBox };
            break;
          }
          const linkedCard = parseLinkedSessionToolCall(b.name, b.input, r?.text, r?.isError);
          if (linkedCard) {
            push({ kind: 'linked_session', key: `${key}:linked`, card: linkedCard });
            it.resultFiles[b.id]?.forEach((f, j) => push({ kind: 'file', key: `${key}:file${j}`, block: f }));
            break;
          }
          const filesForCall = it.resultFiles[b.id];
          const imgsForCall = it.resultImages[b.id];
          if (b.name === 'SendUserFile' && !r?.isError && ((filesForCall && filesForCall.length > 0) || (imgsForCall && imgsForCall.length > 0))) {
            imgsForCall?.forEach((img, j) => push({ kind: 'image', key: `${key}:img${j}`, block: img }));
            filesForCall?.forEach((f, j) => push({ kind: 'file', key: `${key}:file${j}`, block: f }));
            break;
          }
          const e: ToolEntry = { kind: 'tool', key, name: b.name, input: b.input, streaming };
          if (r) e.result = r;
          const p = it.progress[b.id]; if (p !== undefined) e.progress = p;
          const im = it.resultImages[b.id]; if (im?.length) e.images = im;
          addTool(e);
          it.resultFiles[b.id]?.forEach((f, j) => push({ kind: 'file', key: `${key}:file${j}`, block: f }));
          break;
        }
        case 'tool_result':
          addTool({ kind: 'tool', key, name: b.toolName, result: b, streaming: false });
          break;
        case 'image':
          push({ kind: 'image', key, block: b });
          break;
        case 'file':
          push({ kind: 'file', key, block: b });
          break;
      }
    });
    if (m.status === 'error') push({ kind: 'error', key: `${m.id}:error`, text: m.errorText || '本轮出错' });
    else if (streaming && m.blocks.length === 0) push({ kind: 'typing', key: `${m.id}:typing` });
  }
  finishTurn();
  return turns;
}

/** Rebuilt entry lists compare equal when their parts are the same references (memo comparator for tool groups). */
export function sameEntries(a: GroupEntry[], b: GroupEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    if (x.kind !== y.kind || x.key !== y.key) return false;
    if (x.kind === 'thinking') return x.text === (y as ThinkingEntry).text && x.streaming === y.streaming;
    const t = y as ToolEntry;
    return x.name === t.name && x.input === t.input && x.result === t.result && x.progress === t.progress
      && x.streaming === t.streaming && sameList(x.images, t.images);
  });
}
function sameList<T>(a: T[] | undefined, b: T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/** Segments rebuilt by buildTurns() compare equal when every segment holds the same parts (memo comparator for a turn). */
export function sameSegments(a: Segment[], b: Segment[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    if (x.kind !== y.kind || x.key !== y.key) return false;
    switch (x.kind) {
      case 'text': case 'error': return x.text === (y as typeof x).text;
      case 'thinking': return x.text === (y as typeof x).text && x.streaming === (y as typeof x).streaming;
      case 'image': case 'file': return x.block === (y as typeof x).block;
      case 'linked_session': return sameLinkedSessionCard(x.card, (y as typeof x).card);
      case 'wrap_up': return sameWrapUpBox(x.box, (y as typeof x).box);
      case 'tools': return sameEntries(x.entries, (y as typeof x).entries);
      case 'typing': return true;
    }
  });
}

/** Visual line estimate (hard newlines + wrapping at ~`wrap` chars) above which a user bubble starts collapsed. */
export function isLongText(text: string, maxLines = 12, wrap = 70): boolean {
  let lines = 0;
  for (const l of text.split('\n')) {
    lines += Math.max(1, Math.ceil(l.length / wrap));
    if (lines > maxLines) return true;
  }
  return false;
}

/**
 * Extract `{ action, url }` when a tool call targets NoPear's built-in `browser` tool across ANY Agent runtime:
 * - Built-in `NoPear (API)`: `name === "browser"`
 * - ACP / MCP CLI Agents (`Claude Code`, `Codex`, `Antigravity`, `Grok`):
 *   `"MCP Tool browser"`, `"mcp__nopear__browser"`, `"nopear:browser"`, `"nopear/browser"`, `"nopear.browser"`,
 *   or generic MCP invocations carrying `{ ToolName: "browser", ServerName?: "nopear", Arguments?: { ... } }`.
 */
export function extractBrowserToolAction(
  name: string,
  input?: unknown,
): { action?: string; url?: string } | null {
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  const trimmed = name.trim();
  const isDirectBrowser =
    trimmed === 'browser' ||
    trimmed === 'MCP Tool browser' ||
    /^(?:mcp__nopear__browser|nopear[:/.]browser)$/i.test(trimmed);
  const isWrappedMcpBrowser =
    rec !== null &&
    rec.ToolName === 'browser' &&
    (!rec.ServerName || rec.ServerName === 'nopear');

  if (!isDirectBrowser && !isWrappedMcpBrowser) return null;

  const args =
    rec && rec.Arguments && typeof rec.Arguments === 'object'
      ? (rec.Arguments as Record<string, unknown>)
      : rec;
  const action = typeof args?.action === 'string' ? args.action : undefined;
  const url = typeof args?.url === 'string' ? args.url : undefined;
  return { action, url };
}

/** True when a live `tool_call` should automatically ensure the machine's built-in browser pane is open. */
export function isBrowserOpenTrigger(name: string, input?: unknown): boolean {
  const hit = extractBrowserToolAction(name, input);
  if (!hit) return false;
  if (hit.action === 'close') return false;
  return true;
}
