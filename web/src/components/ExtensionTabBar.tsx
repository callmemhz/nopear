import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { sessionKey, type Attachment } from '@nopear/protocol';
import { engine } from '../engine';
import { enqueueComposerAttachments } from './Composer';
import { sendToActiveOrNewDot } from '../lib/dotStore';
import {
  captureExtensionActiveTab,
  formatExtensionPageClip,
  getExtensionActiveTab,
  getExtensionRelayEnabled,
  onExtensionEvent,
  openExtensionFullWorkspace,
  setExtensionRelayEnabled,
  subscribeExtensionRelayEnabled,
  type ExtensionActiveTab,
  type ExtensionClipPayload,
} from '../lib/extension';
import { useIsMobile } from '../lib/useMediaQuery';
import { appendClipToWebNewDraft } from '../routes/new-session';

function parseActiveSessionRoute(pathname: string): { workerId: string; sessionId: string } | null {
  if (!pathname.startsWith('/s/')) return null;
  const parts = pathname.slice(3).split('/');
  const workerId = decodeURIComponent(parts[0] ?? '');
  const sessionId = decodeURIComponent(parts[1] ?? '');
  return workerId && sessionId ? { workerId, sessionId } : null;
}

function domainOf(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return u.host || rawUrl;
  } catch {
    return rawUrl;
  }
}

export async function deliverExtensionClipToWorkspace(opts: {
  clip: Omit<ExtensionClipPayload, 'kind'>;
  pathname: string;
  navigate: ReturnType<typeof useNavigate>;
  reportError: (err: unknown) => void;
}): Promise<void> {
  const { clip, pathname, navigate, reportError } = opts;
  const formatted = formatExtensionPageClip({
    title: clip.title,
    url: clip.url,
    selectionText: clip.selectionText,
    textExcerpt: clip.textExcerpt,
    includeExcerpt: clip.mode === 'war-room',
  });

  if (clip.mode === 'war-room') {
    try {
      const prompt = `请处理我当前浏览的网页内容（按总控职责复用已有相关会话或新开子会话跟进）：\n\n${formatted}`;
      const dot = await sendToActiveOrNewDot({ text: prompt });
      void navigate({
        to: '/s/$workerId/$sessionId',
        params: { workerId: dot.workerId, sessionId: dot.id },
      });
    } catch (err) {
      reportError(err);
    }
    return;
  }

  const attachments: Attachment[] = [];
  if (clip.screenshotBase64) {
    const mediaType = clip.screenshotMediaType || 'image/png';
    const ext = mediaType.includes('jpeg') ? 'jpg' : 'png';
    attachments.push({
      kind: 'image',
      name: `chrome-tab-${Date.now()}.${ext}`,
      mediaType,
      dataBase64: clip.screenshotBase64,
    });
  }

  const activeSession = parseActiveSessionRoute(pathname);
  if (activeSession) {
    const key = sessionKey(activeSession.workerId, activeSession.sessionId);
    const cur = engine.store.getState().drafts[key] ?? '';
    const nextText = cur.trim() ? `${cur.trimEnd()}\n\n${formatted}` : formatted;
    engine.setDraft(activeSession.workerId, activeSession.sessionId, nextText);
    if (attachments.length > 0) {
      enqueueComposerAttachments(activeSession.workerId, activeSession.sessionId, attachments);
    }
    return;
  }

  appendClipToWebNewDraft({
    text: formatted,
    attachments,
  });
  if (pathname !== '/new') {
    void navigate({ to: '/new', search: { workerId: undefined, projectId: undefined } });
  }
}

export function ExtensionTabBar({ onError }: { onError: (err: unknown) => void }) {
  const [activeTab, setActiveTab] = useState<ExtensionActiveTab | null>(null);
  const [faviconBroken, setFaviconBroken] = useState(false);
  const [busyMode, setBusyMode] = useState<'clip' | 'shot' | null>(null);
  const [relayOn, setRelayOn] = useState(() => getExtensionRelayEnabled());
  const isNarrow = useIsMobile();
  const locationObj = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    let alive = true;
    void getExtensionActiveTab().then((t) => {
      if (alive) {
        setActiveTab(t);
        setFaviconBroken(false);
      }
    });
    const offEvent = onExtensionEvent((ev) => {
      if (ev.kind === 'active-tab') {
        setActiveTab(ev.tab);
        setFaviconBroken(false);
      }
    });
    const offRelay = subscribeExtensionRelayEnabled((next) => setRelayOn(next));
    return () => {
      alive = false;
      offEvent();
      offRelay();
    };
  }, []);

  const toggleRelay = () => {
    const next = !relayOn;
    setExtensionRelayEnabled(next);
    engine.setClientBrowserEnabled(next);
  };

  const handleCapture = async (includeScreenshot: boolean) => {
    if (busyMode) return;
    setBusyMode(includeScreenshot ? 'shot' : 'clip');
    try {
      const cap = await captureExtensionActiveTab({ includeScreenshot });
      if (!cap) {
        throw new Error('当前没有可读取的网页标签页（Chrome 内部页面受浏览器安全限制无法读取）');
      }
      await deliverExtensionClipToWorkspace({
        clip: {
          mode: includeScreenshot ? 'screenshot' : cap.selectionText ? 'selection' : 'page',
          title: cap.title,
          url: cap.url,
          selectionText: cap.selectionText,
          textExcerpt: cap.textExcerpt,
          screenshotBase64: cap.screenshotBase64,
          screenshotMediaType: cap.screenshotMediaType,
        },
        pathname: locationObj.pathname,
        navigate,
        reportError: onError,
      });
    } catch (err) {
      onError(err);
    } finally {
      setBusyMode(null);
    }
  };

  const domain = activeTab?.url ? domainOf(activeTab.url) : '';
  const displayTitle = activeTab?.title?.trim() || domain || '等待网页标签页…';

  return (
    <div
      data-testid="extension-tab-bar"
      className="flex h-8 shrink-0 items-center gap-1.5 border-b border-zinc-200/80 bg-zinc-100/75 px-2.5 text-xs dark:border-zinc-800/80 dark:bg-zinc-900/75"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5" title={activeTab ? `${activeTab.title}\n${activeTab.url}` : '当前未选中外部网页标签'}>
        {activeTab?.favIconUrl && !faviconBroken ? (
          <img
            src={activeTab.favIconUrl}
            alt=""
            className="h-3.5 w-3.5 shrink-0 rounded-xs"
            onError={() => setFaviconBroken(true)}
          />
        ) : (
          <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
        )}
        <span className="truncate font-medium text-zinc-700 dark:text-zinc-200">{displayTitle}</span>
      </div>

      <button
        type="button"
        data-testid="ext-clip-tab-btn"
        disabled={!activeTab || busyMode !== null}
        onClick={() => void handleCapture(false)}
        title="将当前标签页链接（及网页里划选的文字）引用到输入框"
        className="shrink-0 rounded-md border border-zinc-200/90 bg-white/90 px-1.5 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-zinc-700/80 dark:bg-zinc-800/90 dark:text-zinc-200 dark:hover:bg-zinc-700/80"
      >
        {busyMode === 'clip' ? '提取中…' : '+ 引用'}
      </button>

      <button
        type="button"
        data-testid="ext-shot-tab-btn"
        disabled={!activeTab || busyMode !== null}
        onClick={() => void handleCapture(true)}
        title="截取当前标签页画面并附带网页链接放入输入框"
        className="shrink-0 rounded-md border border-zinc-200/90 bg-white/90 px-1.5 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-zinc-700/80 dark:bg-zinc-800/90 dark:text-zinc-200 dark:hover:bg-zinc-700/80"
      >
        {busyMode === 'shot' ? '截图中…' : '截图'}
      </button>

      <button
        type="button"
        data-testid="ext-relay-toggle-btn"
        onClick={toggleRelay}
        aria-pressed={relayOn}
        title={
          relayOn
            ? '真实标签页接管已开启：本地与远程 Agent 的浏览器工具将直接操纵当前 Chrome 标签页（共享登录态、零黄条警告）。点击可暂停接管'
            : '真实标签页接管已暂停：点击开启后，Agent 可直接驱动你的真实 Chrome 标签页'
        }
        className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition ${
          relayOn
            ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/15 dark:text-emerald-300'
            : 'border-zinc-200/90 bg-white/70 text-zinc-500 hover:text-zinc-700 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-400'
        }`}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${relayOn ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
        <span>接管</span>
      </button>

      {isNarrow && (
        <button
          type="button"
          onClick={openExtensionFullWorkspace}
          title="在独立 Chrome 标签页展开完整工作台"
          aria-label="展开完整工作台"
          className="grid h-5 w-5 shrink-0 place-items-center rounded text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        >
          ↗
        </button>
      )}
    </div>
  );
}
