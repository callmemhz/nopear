import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Block } from '@nopear/protocol';
import { FILE_ICONS, fileBlobType, fileKind, type FileKind } from '@nopear/core';
import { engine } from '../engine';
import { getDesktopBridge } from '../lib/desktop';
import { formatBytes } from '../lib/format';
import { reportError } from '../routes/root';
import { writeClipboard } from './CopyButton';
import { useFilePreview } from './FilePreviewModal';
import { Markdown } from './Markdown';
import { ImageGroup, ViewableImage } from './ImageViewer';
import { Spinner } from './Icons';

type FileBlock = Extract<Block, { type: 'file' }>;

/** Text / markdown previews decode at most this many bytes (the download keeps the whole file). */
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** Kinds whose blob URL may be opened as a top-level tab: html and svg could run script in the app's origin. */
const NEW_TAB: readonly FileKind[] = ['video', 'audio', 'image', 'pdf', 'markdown', 'text'];

interface Loaded { url: string; text?: string; truncated?: boolean }
type LoadState = { status: 'idle' } | { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: Loaded };

function Preview({ kind, block, data }: { kind: FileKind; block: FileBlock; data: Loaded }) {
  const label = block.title || block.name;
  const cap = data.truncated && (
    <div className="muted mb-2 text-[12px]">文件较大，仅显示前 {formatBytes(TEXT_PREVIEW_MAX_BYTES)}，完整内容请下载。</div>
  );
  switch (kind) {
    case 'video': return <video controls src={data.url} className="mx-auto max-h-[75vh] max-w-full bg-black" />;
    case 'audio': return <audio controls src={data.url} className="w-full" />;
    case 'image':
      return <ImageGroup><ViewableImage src={data.url} className="mx-auto max-h-[75vh] max-w-full rounded-md" /></ImageGroup>;
    // svg via <img> only: scripts never run there (a top-level svg document would run them in our origin)
    case 'svg': return <img src={data.url} alt={label} className="mx-auto max-h-[75vh] max-w-full rounded-md bg-white" />;
    case 'html':
      return (
        <>
          <div className="muted mb-2 text-[12px]">网页在沙箱中运行（不能访问本站的登录态与数据）。</div>
          {/* NO allow-same-origin: the page gets an opaque origin and cannot reach our storage/keys */}
          <iframe sandbox="allow-scripts" src={data.url} title={label} className="h-[75vh] w-full rounded-md border panel bg-white" />
        </>
      );
    case 'pdf': return <iframe src={data.url} title={label} className="h-[75vh] w-full rounded-md border panel" />;
    case 'markdown': return <>{cap}<Markdown text={data.text ?? ''} /></>;
    case 'text':
      return (
        <>
          {cap}
          <pre className="max-h-[75vh] overflow-auto whitespace-pre rounded-md bg-code p-3 font-mono text-[12px] leading-5">{data.text}</pre>
        </>
      );
    default: return <div className="muted py-10 text-center text-[14px]">该类型不支持预览，请下载后查看。</div>;
  }
}

function PreviewModal({ kind, block, state, onClose }: { kind: FileKind; block: FileBlock; state: LoadState; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const url = state.status === 'ready' ? state.data.url : null;
  const btn = 'rounded-md px-2 py-1 text-[13px] hover:bg-hover hover:text-ink';
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`文件预览：${block.name}`} data-testid="file-preview"
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-2 sm:p-8" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="card flex max-h-full w-full max-w-5xl flex-col overflow-hidden shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2">
          <span aria-hidden>{FILE_ICONS[kind]}</span>
          <span className="min-w-0 truncate font-medium text-ink">{block.title || block.name}</span>
          <span className="muted shrink-0 text-[12px]">{formatBytes(block.size)}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1 text-subtle">
            {url && <a href={url} download={block.name} className={btn}>下载</a>}
            {url && NEW_TAB.includes(kind) && <a href={url} target="_blank" rel="noopener noreferrer" className={btn}>在新标签页打开</a>}
            <button aria-label="关闭" title="关闭 (Esc)" onClick={onClose} className={`${btn} text-[15px]`}>✕</button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-3">
          {state.status === 'ready' ? <Preview kind={kind} block={block} data={state.data} />
            : state.status === 'error' ? <div className="py-10 text-center text-[14px] text-red-500">文件加载失败：{state.error}</div>
            : <div className="flex items-center justify-center gap-2 py-10 text-subtle"><Spinner className="text-accent" />正在加载…</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * A file the agent sent (send_file): icon, title/name, size, note. Click opens an in-page preview; the bytes are fetched
 * lazily through the (E2E) `blobs.get` RPC on first open and kept as one object URL until the card unmounts.
 */
const INLINE_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const INLINE_AUDIO_MAX_BYTES = 50 * 1024 * 1024;
/** Over network/RPC (remote worker or browser), only auto-preload inline media up to 16 MB; larger remote videos click-to-play so 15 videos in one thread never saturate bandwidth. */
const REMOTE_AUTO_LOAD_MAX_BYTES = 16 * 1024 * 1024;

export const FileCard = memo(function FileCard({ block, workerId }: { block: FileBlock; workerId: string }) {
  const kind = fileKind(block.mediaType);
  const filePreview = useFilePreview();
  const desktopFiles = getDesktopBridge()?.files;
  const isLocalDesktopFile = Boolean(desktopFiles?.isLocalWorker(workerId));
  // Zero-copy <2ms HTTP 206 Range URL on macOS Desktop when the file/blob lives on this Mac!
  const localStreamUrl =
    desktopFiles?.getLocalMediaUrl({
      workerId,
      blobHash: block.blob,
      sourcePath: block.path,
      mediaType: block.mediaType,
    }) ?? null;

  const [open, setOpen] = useState(false);
  const [state, setState] = useState<LoadState>({ status: 'idle' });
  const [downloading, setDownloading] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const urlRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const inlineMedia =
    (kind === 'video' && block.size <= INLINE_VIDEO_MAX_BYTES) ||
    (kind === 'audio' && block.size <= INLINE_AUDIO_MAX_BYTES);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
    };
  }, []);

  const load = useCallback(() => {
    if (localStreamUrl) return;
    setState((cur) => {
      if (cur.status === 'loading' || cur.status === 'ready') return cur;
      engine.rpc(workerId, 'blobs.get', { hash: block.blob }).then((r) => {
        if (!alive.current) return;
        const bytes = r.bytes;
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: fileBlobType(kind, block.mediaType) }));
        urlRef.current = url;
        const data: Loaded = { url };
        if (kind === 'text' || kind === 'markdown') {
          data.truncated = bytes.byteLength > TEXT_PREVIEW_MAX_BYTES;
          data.text = new TextDecoder().decode(bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES));
        }
        setState({ status: 'ready', data });
      }, (e: unknown) => {
        if (alive.current) setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
      });
      return { status: 'loading' };
    });
  }, [localStreamUrl, workerId, block.blob, block.mediaType, kind]);

  useEffect(() => {
    if (!inlineMedia || localStreamUrl) return;
    // Don't auto-pull >16MB videos over remote RPC until clicked
    if (block.size > REMOTE_AUTO_LOAD_MAX_BYTES) return;
    if (typeof IntersectionObserver === 'undefined' || !cardRef.current) {
      load();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          load();
        }
      },
      { rootMargin: '240px' },
    );
    io.observe(cardRef.current);
    return () => io.disconnect();
  }, [inlineMedia, localStreamUrl, block.size, load]);

  const close = useCallback(() => setOpen(false), []);

  const openInRightDockOrModal = () => {
    if (filePreview) {
      filePreview.openBlob({
        blobHash: block.blob,
        name: block.name,
        title: block.title,
        mediaType: block.mediaType,
        size: block.size,
        note: block.note,
        sourcePath: block.path,
      });
      return;
    }
    setOpen(true);
    load();
  };

  const handleRevealInFinder = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!desktopFiles) return;
    const res = await desktopFiles.revealInFinder({
      workerId,
      sourcePath: block.path,
      blobHash: block.blob,
      name: block.name,
    });
    if (!res.ok && res.error) reportError(new Error(res.error));
  };

  const handleOpenSystemApp = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!desktopFiles) return;
    const res = await desktopFiles.openInSystemApp({
      workerId,
      sourcePath: block.path,
      blobHash: block.blob,
      name: block.name,
    });
    if (!res.ok && res.error) reportError(new Error(res.error));
  };

  const handleSaveOrDownload = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (desktopFiles && isLocalDesktopFile) {
      const res = await desktopFiles.saveFileAs({
        workerId,
        sourcePath: block.path,
        blobHash: block.blob,
        name: block.name,
      });
      if (!res.ok && !res.canceled && res.error && res.error !== 'not_local') {
        reportError(new Error(res.error));
      }
      return;
    }
    if (state.status === 'ready') {
      const a = document.createElement('a');
      a.href = state.data.url;
      a.download = block.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    if (downloading) return;
    setDownloading(true);
    try {
      const r = await engine.rpc(workerId, 'blobs.get', { hash: block.blob });
      const dlUrl = URL.createObjectURL(
        new Blob([r.bytes as BlobPart], { type: 'application/octet-stream' }),
      );
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = block.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 10_000);
    } catch (err) {
      reportError(err);
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyPath = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!block.path) return;
    void writeClipboard(block.path).then((ok) => {
      if (!ok) return;
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1400);
    });
  };

  if (inlineMedia) {
    const mediaUrl = localStreamUrl ?? (state.status === 'ready' ? state.data.url : null);
    const modalState: LoadState = localStreamUrl ? { status: 'ready', data: { url: localStreamUrl } } : state;
    return (
      <div ref={cardRef} data-testid="inline-media-card" className="my-2 max-w-2xl space-y-1.5">
        {block.note && (
          <div className="text-[14.5px] leading-relaxed text-ink">{block.note}</div>
        )}
        <div className="overflow-hidden rounded-xl border border-line bg-elev/50 shadow-xs">
          {mediaUrl ? (
            kind === 'video' ? (
              <video
                controls
                playsInline
                preload="metadata"
                src={mediaUrl}
                className="max-h-[440px] w-full bg-black object-contain"
              />
            ) : (
              <div className="p-3">
                <audio controls preload="metadata" src={mediaUrl} className="w-full" />
              </div>
            )
          ) : state.status === 'error' ? (
            <div className="px-3.5 py-6 text-center text-[13px] text-red-500">媒体加载失败：{state.error}</div>
          ) : state.status === 'loading' ? (
            <div className="flex h-44 w-full items-center justify-center gap-2 bg-black/85 text-[13px] text-white/80">
              <Spinner className="text-accent" />
              <span>正在加载{kind === 'video' ? '视频' : '音频'}（{formatBytes(block.size)}）…</span>
            </div>
          ) : (
            <button
              type="button"
              onClick={load}
              className="flex h-44 w-full items-center justify-center gap-2 bg-black/85 text-[13px] font-medium text-white/90 hover:bg-black/75"
            >
              <span>▶ 点击加载播放{kind === 'video' ? '视频' : '音频'}（{formatBytes(block.size)}）</span>
            </button>
          )}
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line/70 px-3 py-1.5 text-[12px] text-subtle">
            <span aria-hidden>{FILE_ICONS[kind]}</span>
            <span
              className="min-w-0 flex-1 truncate font-medium text-ink/85"
              title={block.path ? `${block.title || block.name}\n${block.path}` : block.title || block.name}
            >
              {block.title || block.name}
            </span>
            <span className="shrink-0 text-faint">{formatBytes(block.size)}</span>
            {isLocalDesktopFile ? (
              <>
                <button
                  type="button"
                  onClick={(e) => void handleRevealInFinder(e)}
                  title={block.path ? `在访达中定位：${block.path}` : '导出并在访达中显示'}
                  className="shrink-0 rounded px-1.5 py-0.5 font-medium text-ink/85 hover:bg-hover hover:text-ink"
                >
                  在访达中显示
                </button>
                <button
                  type="button"
                  onClick={(e) => void handleOpenSystemApp(e)}
                  title="使用系统默认播放器（如 QuickTime / IINA）打开"
                  className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
                >
                  系统打开
                </button>
                <button
                  type="button"
                  onClick={(e) => void handleSaveOrDownload(e)}
                  title="另存为到指定目录"
                  className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
                >
                  另存为
                </button>
              </>
            ) : (
              <>
                {block.path && (
                  <button
                    type="button"
                    onClick={handleCopyPath}
                    title={`远端机器路径：${block.path}（点击复制）`}
                    className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
                  >
                    {copiedPath ? '已复制路径' : '复制路径'}
                  </button>
                )}
                {mediaUrl ? (
                  <a
                    href={mediaUrl}
                    download={block.name}
                    className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
                  >
                    下载
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled={downloading}
                    onClick={(e) => void handleSaveOrDownload(e)}
                    className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink disabled:opacity-50"
                  >
                    {downloading ? '下载中…' : '下载'}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              onClick={openInRightDockOrModal}
              className="shrink-0 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              右侧打开
            </button>
          </div>
        </div>
        {open && <PreviewModal kind={kind} block={block} state={modalState} onClose={close} />}
      </div>
    );
  }

  return (
    <div className="my-1.5 max-w-md overflow-hidden rounded-xl border panel">
      <button
        data-testid="file-card"
        onClick={openInRightDockOrModal}
        title={block.path ? `${block.path}\n点击在右侧面板预览` : '在右侧面板预览'}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-hover"
      >
        <span aria-hidden className="text-[22px] leading-none">{FILE_ICONS[kind]}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium text-ink">{block.title || block.name}</span>
          <span className="muted block truncate text-[12px]">{block.title ? `${block.name} · ` : ''}{formatBytes(block.size)}</span>
          {block.note && <span className="muted block truncate text-[12px]">{block.note}</span>}
        </span>
      </button>
      <div className="flex items-center justify-end gap-1.5 border-t border-line/60 px-2.5 py-1 text-[11.5px] text-subtle">
        {isLocalDesktopFile ? (
          <>
            <button
              type="button"
              onClick={(e) => void handleRevealInFinder(e)}
              title={block.path ? `在访达中定位：${block.path}` : '导出并在访达中显示'}
              className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              在访达中显示
            </button>
            <button
              type="button"
              onClick={(e) => void handleSaveOrDownload(e)}
              className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              另存为
            </button>
          </>
        ) : (
          <>
            {block.path && (
              <button
                type="button"
                onClick={handleCopyPath}
                title={`远端机器路径：${block.path}`}
                className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
              >
                {copiedPath ? '已复制路径' : '复制路径'}
              </button>
            )}
            <button
              type="button"
              disabled={downloading}
              onClick={(e) => void handleSaveOrDownload(e)}
              className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              {downloading ? '下载中…' : '下载'}
            </button>
          </>
        )}
      </div>
      {open && <PreviewModal kind={kind} block={block} state={state} onClose={close} />}
    </div>
  );
});
