import { memo, useState } from 'react';
import type { Block } from '@nopear/protocol';
import {
  isLongText,
  noticeView,
  parsePeerSessionMessage,
  stripDotLiveRadar,
  stripLinkedSessionsReminder,
  type NoticeTone,
  type NoticeView,
  type PeerSessionMessageView,
  type ViewItem,
} from '@nopear/core';
import { Markdown } from './Markdown';
import { BlobImage } from './BlobImage';
import { ImageGroup, ViewableImage } from './ImageViewer';
import { Icon } from './Icons';
import { isDesktopApp } from '../lib/desktop';
import { useOpenLinkedSession } from './LinkedSessionCard';

function cleanUserPromptText(raw: string): string {
  return stripLinkedSessionsReminder(stripDotLiveRadar(raw));
}

type ImageBlock = Extract<Block, { type: 'image' }>;

function groupBlocks(blocks: Block[]): Array<{ kind: 'block'; block: Block; i: number } | { kind: 'images'; blocks: Array<{ block: ImageBlock; i: number }> }> {
  const out: Array<{ kind: 'block'; block: Block; i: number } | { kind: 'images'; blocks: Array<{ block: ImageBlock; i: number }> }> = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.type === 'image') {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'images') prev.blocks.push({ block: b, i });
      else out.push({ kind: 'images', blocks: [{ block: b, i }] });
    } else {
      out.push({ kind: 'block', block: b, i });
    }
  }
  return out;
}

export interface MessageActions {
  onRewind?: (messageId: string) => void;
  onFork?: (messageId: string) => void;
  onRetry?: (clientMsgId: string) => void;
  onReedit?: (clientMsgId: string) => void;
}

/** Re-exported for existing callers; the rule is shared with mobile via @nopear/core. */
export { isLongText };

function UserBubble({ item, workerId }: { item: ViewItem; workerId: string }) {
  const m = item.message;
  const p = item.pending;
  const text = cleanUserPromptText(m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join(''));
  const long = isLongText(text);
  const [expanded, setExpanded] = useState(false);
  const collapsed = long && !expanded;
  return (
    <div className={`max-w-[85%] rounded-2xl bg-bubble px-4 py-2.5 text-[15px] leading-7 ${p?.status === 'failed' ? 'ring-1 ring-red-400' : ''} ${p?.status === 'sending' ? 'opacity-70' : ''}`}>
      <div data-testid="user-text" data-collapsed={collapsed}
        className={`whitespace-pre-wrap break-words ${collapsed ? 'max-h-[21rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]' : ''}`}>
        <ImageGroup>
          {groupBlocks(m.blocks).map((g) => {
            if (g.kind === 'images') {
              const renderImg = (b: ImageBlock, idx: number) => b.blob.startsWith('data:')
                ? <ViewableImage key={idx} src={b.blob} className="max-h-48 rounded-lg" />
                : <BlobImage key={idx} workerId={workerId} hash={b.blob} mediaType={b.mediaType} />;
              if (g.blocks.length === 1) {
                const only = g.blocks[0]!;
                return <div key={only.i} className="mt-1">{renderImg(only.block, only.i)}</div>;
              }
              return (
                <div key={g.blocks[0]!.i} className="mt-1.5 flex flex-wrap items-start gap-2 [&_img]:max-h-48 [&_img]:w-auto">
                  {g.blocks.map(({ block, i }) => renderImg(block, i))}
                </div>
              );
            }
            return g.block.type === 'text' ? <span key={g.i}>{cleanUserPromptText(g.block.text)}</span> : null;
          })}
        </ImageGroup>
      </div>
      {long && (
        <button className="mt-1 text-[13px] font-medium text-subtle hover:text-ink" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

const TONE: Record<NoticeTone, { icon: string; cls: string }> = {
  ok: { icon: '✓', cls: 'text-emerald-600 dark:text-emerald-400' },
  error: { icon: '✕', cls: 'text-red-500' },
  warn: { icon: '!', cls: 'text-amber-600 dark:text-amber-400' },
  info: { icon: 'i', cls: 'text-subtle' },
};

/** Background-subagent notification: one slim line (icon + heading + summary); click expands the full markdown. */
function NoticeCard({ v, workerId }: { v: NoticeView; workerId: string }) {
  const [open, setOpen] = useState(false);
  const t = TONE[v.tone];
  return (
    <div data-testid="notice-card" className="my-2 rounded-xl border panel text-[13px]">
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-hover" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-current text-[10px] font-bold ${t.cls}`}>{t.icon}</span>
        <span className="shrink-0 font-medium text-ink">{v.heading}</span>
        {v.summary && <span className="muted min-w-0 truncate">{v.summary}</span>}
        <Icon name="chevronRight" size={14} className={`ml-auto shrink-0 text-subtle transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && <div className="border-t border-line px-3.5 py-2.5"><Markdown text={v.text} workerId={workerId} /></div>}
    </div>
  );
}

function PeerMessageCard({
  peer,
  workerId,
}: {
  peer: PeerSessionMessageView;
  workerId: string;
}) {
  const [open, setOpen] = useState(true);
  const desktop = isDesktopApp();
  const openLinked = useOpenLinkedSession();
  const targetRef = peer.fromSessionId
    ? { workerId: peer.fromWorkerId || workerId, sessionId: peer.fromSessionId }
    : null;
  const senderLabel = peer.fromName ? `#${peer.fromName}` : peer.fromSessionId || '关联会话';

  return (
    <div data-testid="peer-session-message-card" className="my-2.5 rounded-xl border border-accent/30 bg-elev/70 text-[13px]">
      <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-expanded={open}
        >
          <Icon name="fork" size={13} className="shrink-0 text-accent" />
          <span className="shrink-0 text-[11.5px] font-medium text-subtle">来自关联会话</span>
          <span className="shrink-0 rounded bg-accent/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent">
            {senderLabel}
          </span>
          {peer.summary && <span className="min-w-0 flex-1 truncate font-medium text-ink">· {peer.summary}</span>}
          <Icon name="chevronRight" size={13} className={`shrink-0 text-subtle transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
        {targetRef && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => openLinked(targetRef)}
              className="rounded-md px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-hover"
            >
              跳转源卡
            </button>
            {desktop && (
              <button
                type="button"
                onClick={() => openLinked(targetRef, { split: 'horizontal' })}
                className="rounded-md border border-line px-2 py-0.5 text-[11px] text-subtle hover:bg-hover hover:text-ink"
              >
                右侧分屏
              </button>
            )}
          </div>
        )}
      </div>
      {open && peer.message && (
        <div className="border-t border-line/70 px-3.5 py-2.5 text-[13.5px]">
          <Markdown text={peer.message} workerId={workerId} />
        </div>
      )}
    </div>
  );
}

/** User and system messages (assistant output is rendered per turn by AssistantTurn). */
export const MessageItem = memo(function MessageItem({ item, workerId, actions }: { item: ViewItem; workerId: string; actions: MessageActions }) {
  const m = item.message;
  if (m.role === 'user') {
    const rawJoined = cleanUserPromptText(m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
    const peer = parsePeerSessionMessage(rawJoined);
    if (peer) {
      return <PeerMessageCard peer={peer} workerId={workerId} />;
    }
    const p = item.pending;
    const confirmed = !m.id.startsWith('local:');
    return (
      <div className="group flex flex-col items-end gap-1 pt-4">
        <UserBubble item={item} workerId={workerId} />
        <div className="flex h-6 items-center gap-1 text-[12px]">
          {p?.status === 'sending' && <span className="muted">发送中…</span>}
          {p?.status === 'sent' && <span className="muted">已送达，等待回显</span>}
          {p?.status === 'failed' && (
            <>
              <span className="text-red-500">发送失败{p.error ? `：${p.error}` : ''}</span>
              <button className="underline" onClick={() => actions.onRetry?.(p.clientMsgId)}>重发</button>
              <button className="underline" onClick={() => actions.onReedit?.(p.clientMsgId)}>重新编辑</button>
            </>
          )}
          {confirmed && (
            <span className="muted flex gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              <button className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-ink" title="撤回到这条消息之前，并把它放回输入框" onClick={() => actions.onRewind?.(m.id)}>
                <Icon name="undo" size={13} />撤回
              </button>
              <button className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-ink" title="从这里分叉出新会话" onClick={() => actions.onFork?.(m.id)}>
                <Icon name="fork" size={13} />分叉
              </button>
            </span>
          )}
        </div>
      </div>
    );
  }
  const nv = noticeView(m);
  if (nv) return <NoticeCard v={nv} workerId={workerId} />;
  // system (and any stray role) — a quiet dashed note
  return (
    <div className="muted my-3 rounded-xl border border-dashed panel px-3.5 py-2.5 text-[13px]">
      <ImageGroup>
        {groupBlocks(m.blocks).map((g) => {
          if (g.kind === 'images') {
            const renderImg = (b: ImageBlock, idx: number) => b.blob.startsWith('data:')
              ? <ViewableImage key={idx} src={b.blob} className="max-h-80 rounded-lg border panel" />
              : <BlobImage key={idx} workerId={workerId} hash={b.blob} mediaType={b.mediaType} />;
            if (g.blocks.length === 1) {
              const only = g.blocks[0]!;
              return renderImg(only.block, only.i);
            }
            return (
              <div key={g.blocks[0]!.i} className="mt-2 flex flex-wrap items-start gap-2.5 [&_img]:max-h-60 [&_img]:w-auto">
                {g.blocks.map(({ block, i }) => renderImg(block, i))}
              </div>
            );
          }
          return g.block.type === 'text' && g.block.text ? <Markdown key={g.i} text={g.block.text} workerId={workerId} /> : null;
        })}
      </ImageGroup>
    </div>
  );
}, sameItem);

function shallowEq(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}
/** selectMessages() rebuilds ViewItems each render; compare their parts by reference instead. */
export function sameItem(
  p: { item: ViewItem; workerId: string; actions: MessageActions },
  n: { item: ViewItem; workerId: string; actions: MessageActions },
): boolean {
  return p.workerId === n.workerId && p.actions === n.actions
    && p.item.message === n.item.message && p.item.pending === n.item.pending
    && shallowEq(p.item.results, n.item.results) && shallowEq(p.item.progress, n.item.progress)
    && sameLists(p.item.resultImages, n.item.resultImages) && sameLists(p.item.resultFiles, n.item.resultFiles);
}
/** resultImages/resultFiles arrays are rebuilt by selectMessages(); their blocks are stable, so compare element-wise. */
function sameLists<T>(a: Record<string, T[]>, b: Record<string, T[]>): boolean {
  if (a === b) return true;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => { const x = a[k]!, y = b[k]; return !!y && x.length === y.length && x.every((im, i) => im === y[i]); });
}
