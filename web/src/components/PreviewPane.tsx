import { useEffect, useRef, useState, type FormEvent } from 'react';
import { openRemoteBrowser, openRemotePreview, type InlinePreviewTarget } from '../lib/preview';
import { useResizable } from '../lib/useResizable';
import { Icon } from './Icons';

function extractNextPath(url: string): string {
  try {
    const u = new URL(url);
    if (u.pathname === '/__nopear_preview_auth') return u.searchParams.get('next') || '/';
    return `${u.pathname || '/'}${u.search}${u.hash}`;
  } catch {
    return '/';
  }
}

export function PreviewPaneBody({
  target,
  dragging = false,
  onClose,
}: {
  target: InlinePreviewTarget;
  dragging?: boolean;
  onClose?: () => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [nav, setNav] = useState<{ entries: { url: string; path: string }[]; index: number }>(() => ({
    entries: [{ url: target.url, path: extractNextPath(target.url) }],
    index: 0,
  }));
  const [pathInput, setPathInput] = useState(() => extractNextPath(target.url));
  const [reloadNonce, setReloadNonce] = useState(0);

  // Sync incoming target updates (e.g. clicking another link or port) into navigation history.
  const targetKey = `${target.workerId}:${target.port}:${target.nonce}`;
  const prevTargetKey = useRef(targetKey);
  useEffect(() => {
    if (prevTargetKey.current === targetKey) return;
    prevTargetKey.current = targetKey;
    const nextPath = extractNextPath(target.url);
    setPathInput(nextPath);
    setNav((prev) => {
      const sameOrigin = prev.entries[prev.index]?.url.startsWith(target.origin);
      if (!sameOrigin || target.kind === 'browser') {
        return { entries: [{ url: target.url, path: nextPath }], index: 0 };
      }
      const nextEntries = [...prev.entries.slice(0, prev.index + 1), { url: target.url, path: nextPath }];
      return { entries: nextEntries, index: nextEntries.length - 1 };
    });
  }, [targetKey, target.url, target.origin, target.kind]);

  const current = nav.entries[nav.index] ?? { url: target.url, path: '/' };
  const isBrowser = target.kind === 'browser';
  const canBack = isBrowser || nav.index > 0;
  const canForward = isBrowser || nav.index < nav.entries.length - 1;

  const directUrlFor = (p: string) => `${target.origin}${p.startsWith('/') ? p : `/${p}`}`;

  const goBack = () => {
    if (isBrowser) {
      iframeRef.current?.contentWindow?.postMessage({ type: 'nopear-nav', action: 'back' }, target.origin);
      return;
    }
    if (nav.index <= 0) return;
    const nextIndex = nav.index - 1;
    const entry = nav.entries[nextIndex]!;
    const entries = [...nav.entries];
    entries[nextIndex] = { url: directUrlFor(entry.path), path: entry.path };
    setNav({ entries, index: nextIndex });
    setPathInput(entry.path);
  };

  const goForward = () => {
    if (isBrowser) {
      iframeRef.current?.contentWindow?.postMessage({ type: 'nopear-nav', action: 'forward' }, target.origin);
      return;
    }
    if (nav.index >= nav.entries.length - 1) return;
    const nextIndex = nav.index + 1;
    const entry = nav.entries[nextIndex]!;
    const entries = [...nav.entries];
    entries[nextIndex] = { url: directUrlFor(entry.path), path: entry.path };
    setNav({ entries, index: nextIndex });
    setPathInput(entry.path);
  };

  const reload = () => {
    if (isBrowser) {
      iframeRef.current?.contentWindow?.postMessage({ type: 'nopear-nav', action: 'reload' }, target.origin);
      return;
    }
    const directUrl = directUrlFor(current.path);
    setNav((prev) => {
      const entries = [...prev.entries];
      entries[prev.index] = { url: directUrl, path: current.path };
      return { ...prev, entries };
    });
    setReloadNonce((n) => n + 1);
  };

  const onPathSubmit = (e: FormEvent) => {
    e.preventDefault();
    const raw = pathInput.trim();
    const nextPath = raw.startsWith('/') ? raw : `/${raw}`;
    const directUrl = `${target.origin}${nextPath}`;
    setPathInput(nextPath);
    setNav((prev) => {
      const entries = [...prev.entries.slice(0, prev.index + 1), { url: directUrl, path: nextPath }];
      return { entries, index: entries.length - 1 };
    });
  };

  const openInNewTab = () => {
    if (isBrowser) {
      void openRemoteBrowser(target.workerId, { newTab: true });
    } else {
      void openRemotePreview(target.workerId, target.port, current.path, { newTab: true });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="panel flex h-10 shrink-0 items-center gap-1 border-b px-2">
        <button
          type="button"
          disabled={!canBack}
          className="btn-icon h-7 w-7 disabled:opacity-35"
          title="后退"
          aria-label="后退"
          onClick={goBack}
        >
          <Icon name="arrowLeft" size={14} />
        </button>
        <button
          type="button"
          disabled={!canForward}
          className="btn-icon h-7 w-7 disabled:opacity-35"
          title="前进"
          aria-label="前进"
          onClick={goForward}
        >
          <Icon name="arrowRight" size={14} />
        </button>
        <button
          type="button"
          className="btn-icon h-7 w-7"
          title="刷新"
          aria-label="刷新预览"
          onClick={reload}
        >
          <Icon name="refresh" size={14} />
        </button>

        {isBrowser ? (
          <div className="mx-1 flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name="monitor" size={14} className="text-emerald-600 dark:text-emerald-400" />
            <span className="truncate text-[12.5px] font-medium text-ink">{target.title}</span>
          </div>
        ) : (
          <form onSubmit={onPathSubmit} className="mx-1 flex min-w-0 flex-1 items-center">
            <span className="muted shrink-0 rounded-l-md border border-r-0 border-line bg-active px-2 py-1 font-mono text-[11px]">
              :{target.port}
            </span>
            <input
              type="text"
              aria-label="预览路径"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              className="input h-[26px] min-w-0 flex-1 rounded-l-none py-0 font-mono text-[11px]"
              placeholder="/"
            />
          </form>
        )}

        <button
          type="button"
          className="btn-icon h-7 w-7"
          title="在新标签页打开"
          aria-label="在新标签页打开"
          onClick={openInNewTab}
        >
          <Icon name="externalLink" size={14} />
        </button>
        {onClose && (
          <button
            type="button"
            className="btn-icon h-7 w-7"
            title="关闭预览"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <Icon name="x" size={14} />
          </button>
        )}
      </div>
      <div className="relative min-h-0 flex-1 bg-white">
        <iframe
          ref={iframeRef}
          key={`${current.url}:${reloadNonce}`}
          src={current.url}
          title={target.title}
          allow="clipboard-read; clipboard-write; fullscreen"
          className={`h-full w-full border-0 ${dragging ? 'pointer-events-none' : ''}`}
        />
      </div>
    </div>
  );
}

export function PreviewPane({
  target,
  onClose,
}: {
  target: InlinePreviewTarget;
  onClose: () => void;
}) {
  const { width, dragging, handleProps } = useResizable({
    storageKey: 'nopear:preview-pane-w',
    min: 360,
    max: 1280,
    defaultWidth: 640,
    edge: 'left',
  });

  return (
    <aside
      data-testid="preview-pane"
      style={{ width }}
      className="surface panel relative flex h-full shrink-0 flex-col border-l"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整预览宽度"
        title="拖拽调整宽度（双击恢复默认）"
        {...handleProps}
        className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize select-none transition-colors ${
          dragging ? 'bg-accent/60' : 'hover:bg-accent/40'
        }`}
      />
      <PreviewPaneBody target={target} dragging={dragging} onClose={onClose} />
    </aside>
  );
}
