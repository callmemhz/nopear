import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FILE_ICONS,
  fileBaseName,
  fileBlobType,
  inferFileKindAndMime,
  parseFileLineRange,
  resolveAgainstBaseDir,
  type FileKind,
} from '@nopear/core';
import { engine } from '../engine';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { reportError } from '../routes/root';
import {
  fileViewerTabMeta,
  fileViewerTargetKey,
  type FileViewerTarget,
} from '../lib/fileViewer';
import { formatBytes } from '../lib/format';
import { writeClipboard } from './CopyButton';
import { Icon, Spinner } from './Icons';
import { ImageGroup, ViewableImage } from './ImageViewer';
import { Markdown } from './Markdown';

export { fileViewerTabMeta, fileViewerTargetKey, type FileViewerTarget };

/** Text / markdown previews decode at most 2 MiB in-memory; download always saves full bytes. */
const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** Kinds safe to open as a top-level blob tab in a browser (`html` & `svg` are excluded to preserve origin isolation). */
const SAFE_NEW_TAB_KINDS: readonly FileKind[] = ['video', 'audio', 'image', 'pdf', 'markdown', 'text'];

interface LoadedViewerData {
  name: string;
  size: number;
  bytes: Uint8Array | null;
  fileKind: FileKind;
  blobUrl: string;
  isDirectStream?: boolean;
  text: string | null;
  truncated: boolean;
}

export function FileViewerPane({
  target,
  onClose,
  onFocusPane,
}: {
  target: FileViewerTarget;
  onClose?: () => void;
  onFocusPane?: () => void;
}) {
  const desktop = isDesktopApp();
  const desktopFiles = getDesktopBridge()?.files;
  const isLocalDesktopWorker = Boolean(desktopFiles?.isLocalWorker(target.workerId));
  const sessionId = target.kind === 'path' ? target.sessionId : target.sessionId;
  const sessionCwd = sessionId
    ? engine.store.getState().sessions[target.workerId]?.[sessionId]?.cwd
    : undefined;
  const rawSourcePath =
    target.kind === 'path' ? target.path : target.sourcePath;
  const targetSourcePath = rawSourcePath
    ? resolveAgainstBaseDir(sessionCwd, rawSourcePath)
    : undefined;
  const targetBlobHash = target.kind === 'blob' ? target.blobHash : undefined;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<LoadedViewerData | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [copiedKind, setCopiedKind] = useState<'path' | 'text' | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const codeContainerRef = useRef<HTMLPreElement | null>(null);
  const targetIdentity = fileViewerTargetKey(target);

  useEffect(() => {
    setRawMode(false);
    setCopiedKind(null);
  }, [targetIdentity]);

  useEffect(() => {
    let alive = true;
    let createdUrl: string | null = null;

    // Fast path on macOS Desktop: stream local video/audio/pdf/image directly from SSD via HTTP 206 Range in <2ms!
    const preInferred = inferFileKindAndMime({
      path: target.kind === 'path' ? target.path : target.name,
      mediaType: target.kind === 'blob' ? target.mediaType : undefined,
    });
    const streamableBinary =
      preInferred.kind === 'video' ||
      preInferred.kind === 'audio' ||
      preInferred.kind === 'pdf' ||
      preInferred.kind === 'image';
    const directUrl =
      streamableBinary && desktopFiles
        ? desktopFiles.getLocalMediaUrl({
            workerId: target.workerId,
            blobHash: targetBlobHash,
            sourcePath: targetSourcePath,
            mediaType: preInferred.mime,
          })
        : null;

    if (directUrl) {
      const displayName = target.kind === 'path' ? fileBaseName(target.path) : target.name;
      setData((prev) => {
        if (prev?.blobUrl && !prev.isDirectStream) URL.revokeObjectURL(prev.blobUrl);
        return {
          name: displayName,
          size: target.kind === 'blob' ? target.size : 0,
          bytes: null,
          fileKind: preInferred.kind,
          blobUrl: directUrl,
          isDirectStream: true,
          text: null,
          truncated: false,
        };
      });
      setError(null);
      setLoading(false);

      // Non-blocking HEAD probe to populate exact byte size for path targets (or surface 404 cleanly)
      if (typeof fetch === 'function' && directUrl.startsWith('nopear-app://')) {
        void fetch(directUrl, { method: 'HEAD' })
          .then((res) => {
            if (!alive) return;
            if (!res.ok) {
              setError(`本机未找到文件：${targetSourcePath || displayName}`);
              return;
            }
            const len = Number(res.headers.get('content-length') || 0);
            if (Number.isFinite(len) && len > 0) {
              setData((prev) => (prev && prev.blobUrl === directUrl ? { ...prev, size: len } : prev));
            }
          })
          .catch(() => {
            // Ignore in non-protocol test environments
          });
      }
      return;
    }

    setLoading(true);
    setError(null);

    const fetchPromise =
      target.kind === 'path'
        ? engine.rpc(target.workerId, 'files.read', {
            sessionId: target.sessionId,
            path: target.path,
          })
        : engine
            .rpc(target.workerId, 'blobs.get', { hash: target.blobHash })
            .then((r) => ({ bytes: r.bytes, name: target.name, mediaType: target.mediaType }));

    fetchPromise.then(
      (res) => {
        if (!alive) return;
        const name =
          res.name || (target.kind === 'path' ? fileBaseName(target.path) : target.name);
        const pathHint = target.kind === 'path' ? target.path : target.name;
        const inferred = inferFileKindAndMime({
          path: pathHint,
          mediaType: res.mediaType,
          bytes: res.bytes,
        });
        const safeBlobMime = fileBlobType(inferred.kind, inferred.mime);
        createdUrl = URL.createObjectURL(new Blob([res.bytes as BlobPart], { type: safeBlobMime }));

        const isTextual =
          inferred.kind === 'markdown' || inferred.kind === 'text' || inferred.kind === 'html';
        const truncated = isTextual && res.bytes.byteLength > TEXT_PREVIEW_MAX_BYTES;
        const text = isTextual
          ? new TextDecoder('utf-8', { fatal: false }).decode(
              truncated ? res.bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES) : res.bytes,
            )
          : null;

        setData((prev) => {
          if (prev?.blobUrl && !prev.isDirectStream) URL.revokeObjectURL(prev.blobUrl);
          return {
            name,
            size: res.bytes.byteLength,
            bytes: res.bytes,
            fileKind: inferred.kind,
            blobUrl: createdUrl!,
            isDirectStream: false,
            text,
            truncated,
          };
        });
        setLoading(false);
      },
      (err: unknown) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );

    return () => {
      alive = false;
      if (createdUrl) {
        // Only revoke if `data` didn't take ownership or on unmount cleanup below
      }
    };
  }, [
    targetIdentity,
    reloadSeq,
    target.workerId,
    target.kind === 'path' ? target.sessionId : target.blobHash,
  ]);

  // Revoke latest blobUrl on unmount
  const latestUrlRef = useRef<string | null>(null);
  latestUrlRef.current = data && !data.isDirectStream ? data.blobUrl : null;
  useEffect(() => {
    return () => {
      if (latestUrlRef.current) {
        URL.revokeObjectURL(latestUrlRef.current);
        latestUrlRef.current = null;
      }
    };
  }, []);

  const lineRange = useMemo(
    () => (target.kind === 'path' ? parseFileLineRange(target.hash) : null),
    [target],
  );

  // Auto-scroll to `#Lstart` anchor whenever loaded or when `target.hash` changes!
  useEffect(() => {
    if (!lineRange || !data?.text) return;
    if ((data.fileKind === 'markdown' || data.fileKind === 'html') && !rawMode) {
      // Switch to source mode automatically if user clicked a specific `#L10-L20` line range on Markdown/HTML!
      setRawMode(true);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const row = codeContainerRef.current?.querySelector<HTMLElement>(
        `[data-line="${lineRange[0]}"]`,
      );
      row?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [lineRange, data?.text, data?.fileKind, rawMode]);

  const download = useCallback(() => {
    if (!data) return;
    if (desktopFiles && isLocalDesktopWorker) {
      void desktopFiles
        .saveFileAs({
          workerId: target.workerId,
          sourcePath: targetSourcePath,
          blobHash: targetBlobHash,
          name: data.name,
        })
        .then((res) => {
          if (!res.ok && !res.canceled && res.error && res.error !== 'not_local') {
            reportError(new Error(res.error));
          }
        });
      return;
    }
    if (!data.bytes) return;
    const dlUrl = URL.createObjectURL(
      new Blob([data.bytes as BlobPart], { type: 'application/octet-stream' }),
    );
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = data.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 10_000);
  }, [data, desktopFiles, isLocalDesktopWorker, target.workerId, targetSourcePath, targetBlobHash]);

  const revealInFinder = useCallback(() => {
    if (!desktopFiles) return;
    const fallbackName = target.kind === 'path' ? fileBaseName(target.path) : target.name;
    void desktopFiles
      .revealInFinder({
        workerId: target.workerId,
        sourcePath: targetSourcePath,
        blobHash: targetBlobHash,
        name: data?.name || fallbackName,
      })
      .then((res) => {
        if (!res.ok && res.error) reportError(new Error(res.error));
      });
  }, [desktopFiles, target, targetSourcePath, targetBlobHash, data?.name]);

  const openInSystemApp = useCallback(() => {
    if (!desktopFiles) return;
    const fallbackName = target.kind === 'path' ? fileBaseName(target.path) : target.name;
    void desktopFiles
      .openInSystemApp({
        workerId: target.workerId,
        sourcePath: targetSourcePath,
        blobHash: targetBlobHash,
        name: data?.name || fallbackName,
      })
      .then((res) => {
        if (!res.ok && res.error) reportError(new Error(res.error));
      });
  }, [desktopFiles, target, targetSourcePath, targetBlobHash, data?.name]);

  const copyPath = useCallback(() => {
    if (!targetSourcePath) return;
    void writeClipboard(targetSourcePath).then((ok) => {
      if (!ok) return;
      setCopiedKind('path');
      setTimeout(() => setCopiedKind((c) => (c === 'path' ? null : c)), 1400);
    });
  }, [targetSourcePath]);

  const copyText = useCallback(() => {
    if (!data?.text) return;
    void writeClipboard(data.text).then((ok) => {
      if (!ok) return;
      setCopiedKind('text');
      setTimeout(() => setCopiedKind((c) => (c === 'text' ? null : c)), 1400);
    });
  }, [data?.text]);

  const meta = fileViewerTabMeta(target);
  const resolvedKind = data?.fileKind ?? meta.fileKind;
  const canToggleRaw = (resolvedKind === 'markdown' || resolvedKind === 'html') && data?.text !== null;
  const isFullBleedEmbed =
    !loading &&
    !error &&
    Boolean(data) &&
    (resolvedKind === 'pdf' || (resolvedKind === 'html' && !rawMode));

  return (
    <div
      data-testid="file-viewer-pane"
      onMouseDownCapture={() => onFocusPane?.()}
      className="flex h-full min-h-0 w-full flex-col bg-app"
    >
      {/* Compact 40px Viewer Action Header */}
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line bg-panel px-2.5">
        <span aria-hidden className="shrink-0 text-[14px] leading-none">
          {FILE_ICONS[resolvedKind]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className="truncate text-[12.5px] font-semibold text-ink"
              title={meta.subtitle || meta.title}
            >
              {data?.name ? (target.kind === 'blob' && target.title ? target.title : data.name) : meta.title}
            </span>
            {lineRange && (
              <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                L{lineRange[0]}
                {lineRange[1] > lineRange[0] ? `-${lineRange[1]}` : ''}
              </span>
            )}
            {((data?.size ?? (target.kind === 'blob' ? target.size : 0)) > 0 || !data?.isDirectStream) && (
              <span className="shrink-0 text-[11px] text-faint">
                {formatBytes(data?.size ?? (target.kind === 'blob' ? target.size : 0))}
              </span>
            )}
          </div>
        </div>

        {canToggleRaw && (
          <div className="flex shrink-0 items-center rounded-md border border-line bg-app p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setRawMode(false)}
              className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                !rawMode ? 'bg-elev text-ink shadow-2xs' : 'text-subtle hover:text-ink'
              }`}
            >
              预览
            </button>
            <button
              type="button"
              onClick={() => setRawMode(true)}
              className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                rawMode ? 'bg-elev text-ink shadow-2xs' : 'text-subtle hover:text-ink'
              }`}
            >
              源码
            </button>
          </div>
        )}

        {target.kind === 'path' && (
          <button
            type="button"
            onClick={() => setReloadSeq((n) => n + 1)}
            title="重新读取最新文件内容"
            className="btn-icon h-7 w-7"
          >
            <span className={`text-xs leading-none ${loading ? 'animate-spin' : ''}`}>↻</span>
          </button>
        )}

        {data?.text !== null && data?.text !== undefined && (
          <button
            type="button"
            onClick={copyText}
            title="复制文件内容"
            className="rounded-md px-2 py-1 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            {copiedKind === 'text' ? '已复制' : '复制'}
          </button>
        )}

        {targetSourcePath && (
          <button
            type="button"
            onClick={copyPath}
            title={targetSourcePath}
            className="hidden rounded-md px-2 py-1 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink sm:inline-flex"
          >
            {copiedKind === 'path' ? '已复制路径' : '复制路径'}
          </button>
        )}

        {isLocalDesktopWorker && (
          <>
            <button
              type="button"
              onClick={revealInFinder}
              title={targetSourcePath ? `在访达中显示：${targetSourcePath}` : '导出并在访达中显示'}
              className="rounded-md px-2 py-1 text-[11.5px] font-medium text-ink/85 transition-colors hover:bg-hover hover:text-ink"
            >
              在访达中显示
            </button>
            <button
              type="button"
              onClick={openInSystemApp}
              title="使用 macOS 默认应用打开（如 QuickTime / IINA / 预览）"
              className="rounded-md px-2 py-1 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink"
            >
              系统打开
            </button>
          </>
        )}

        {data && (
          <button
            type="button"
            onClick={download}
            title={isLocalDesktopWorker ? '另存为到指定位置' : '下载文件到本地'}
            className="rounded-md px-2 py-1 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            {isLocalDesktopWorker ? '另存为' : '下载'}
          </button>
        )}

        {!desktop && data && SAFE_NEW_TAB_KINDS.includes(resolvedKind) && (
          <a
            href={data.blobUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在浏览器新标签页打开"
            className="btn-icon h-7 w-7"
          >
            <Icon name="externalLink" size={13.5} />
          </a>
        )}

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            title="关闭预览"
            aria-label="关闭预览"
            className="btn-icon h-7 w-7"
          >
            <Icon name="x" size={14} />
          </button>
        )}
      </div>

      {/* Sub-bar showing file path or note when present */}
      {meta.subtitle && (
        <div
          className="truncate border-b border-line/60 bg-side/40 px-3 py-1 font-mono text-[11px] text-faint"
          title={meta.subtitle}
        >
          {meta.subtitle}
        </div>
      )}

      {/* Main Preview Body */}
      <div
        className={`min-h-0 flex-1 ${
          isFullBleedEmbed ? 'flex flex-col overflow-hidden' : 'overflow-auto p-3 sm:p-5'
        }`}
      >
        {loading && (
          <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-subtle">
            <Spinner className="text-accent" />
            <span>正在读取文件…</span>
          </div>
        )}

        {!loading && error && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-600 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400">
            读取失败：{error}
          </div>
        )}

        {!loading && !error && data && (
          <>
            {data.truncated && (
              <div className="mb-3 rounded-md border border-amber-300/50 bg-amber-50/70 px-3 py-1.5 text-[12px] text-amber-800 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-300">
                文件较大，仅展示前 {formatBytes(TEXT_PREVIEW_MAX_BYTES)}；点击右上角「下载」可获取完整文件。
              </div>
            )}

            {resolvedKind === 'pdf' ? (
              <iframe
                src={data.blobUrl}
                title={data.name}
                className="h-full w-full flex-1 border-0 bg-zinc-100 dark:bg-zinc-900"
              />
            ) : resolvedKind === 'video' ? (
              <div className="flex min-h-full items-center justify-center">
                <video
                  controls
                  playsInline
                  src={data.blobUrl}
                  className="max-h-[82vh] max-w-full rounded-xl border border-line bg-black shadow-md"
                />
              </div>
            ) : resolvedKind === 'audio' ? (
              <div className="mx-auto flex max-w-lg flex-col items-center gap-4 rounded-xl border border-line bg-elev p-6 shadow-xs">
                <div className="text-3xl">🎵</div>
                <div className="max-w-full truncate text-[13.5px] font-medium text-ink">
                  {data.name}
                </div>
                <audio controls src={data.blobUrl} className="w-full" />
              </div>
            ) : resolvedKind === 'image' ? (
              <div className="flex min-h-full items-center justify-center">
                <ImageGroup>
                  <ViewableImage
                    src={data.blobUrl}
                    className="max-h-[82vh] max-w-full rounded-lg border border-line bg-elev/40 object-contain shadow-xs"
                  />
                </ImageGroup>
              </div>
            ) : resolvedKind === 'svg' ? (
              // Render SVG strictly inside `<img>` so embedded scripts cannot execute in app origin
              <div className="flex min-h-full items-center justify-center">
                <img
                  src={data.blobUrl}
                  alt={data.name}
                  className="max-h-[82vh] max-w-full rounded-lg border border-line bg-white p-2 shadow-xs"
                />
              </div>
            ) : resolvedKind === 'html' && !rawMode ? (
              <div className="flex h-full min-h-0 flex-1 flex-col">
                <div className="border-b border-line bg-side/60 px-3 py-1 text-[11px] text-subtle">
                  沙箱预览模式（已隔离登录态与本地存储）
                </div>
                {/* Strictly `sandbox="allow-scripts"` WITHOUT `allow-same-origin` */}
                <iframe
                  sandbox="allow-scripts"
                  src={data.blobUrl}
                  title={data.name}
                  className="h-full w-full flex-1 border-0 bg-white"
                />
              </div>
            ) : resolvedKind === 'markdown' && !rawMode && data.text !== null ? (
              <div className="chat-column">
                <Markdown
                  text={data.text}
                  workerId={target.workerId}
                  baseDir={
                    targetSourcePath?.startsWith('/')
                      ? targetSourcePath.slice(0, Math.max(1, targetSourcePath.lastIndexOf('/')))
                      : sessionCwd
                  }
                />
              </div>
            ) : data.text !== null ? (
              <pre
                ref={codeContainerRef}
                className="overflow-x-auto rounded-xl border border-line bg-code p-3 font-mono text-[12.5px] leading-relaxed text-ink"
              >
                {data.text.split('\n').map((line, i) => {
                  const ln = i + 1;
                  const highlighted =
                    lineRange !== null && ln >= lineRange[0] && ln <= lineRange[1];
                  return (
                    <div
                      key={ln}
                      data-line={ln}
                      className={`flex gap-3 rounded-xs px-1.5 ${
                        highlighted ? 'bg-amber-300/35 dark:bg-amber-500/20' : ''
                      }`}
                    >
                      <span className="w-10 shrink-0 select-none text-right text-faint">
                        {ln}
                      </span>
                      <span className="whitespace-pre">{line || ' '}</span>
                    </div>
                  );
                })}
              </pre>
            ) : (
              <div className="py-16 text-center">
                <div className="mb-2 text-3xl">📦</div>
                <p className="text-[13.5px] text-subtle">
                  此二进制文件（{formatBytes(data.size)}）暂不支持直接渲染
                </p>
                <button type="button" onClick={download} className="btn-primary mt-4">
                  下载文件
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
