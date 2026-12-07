import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { engine } from '../engine';
import { formatBytes } from '../lib/format';
import { Icon } from './Icons';
import { Markdown } from './Markdown';

interface FilePreviewCtx {
  openFile: (path: string, hash?: string) => void;
}

const Ctx = createContext<FilePreviewCtx | null>(null);

export function useFilePreview(): FilePreviewCtx | null {
  return useContext(Ctx);
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

const TEXT_EXTS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'log', 'csv', 'tsv',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'jsonl',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp',
  'sh', 'bash', 'zsh', 'fish', 'sql', 'graphql', 'gql',
  'html', 'htm', 'xml', 'css', 'scss', 'less', 'vue', 'svelte',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'dockerfile', 'makefile',
]);

function extOf(path: string): string {
  const base = path.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase();
}

function isProbablyText(bytes: Uint8Array, ext: string): boolean {
  if (TEXT_EXTS.has(ext)) return true;
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function parseLineRange(hash?: string): [number, number] | null {
  if (!hash) return null;
  const m = /^#?L(\d+)(?:-L?(\d+))?$/i.exec(hash.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return Number.isFinite(start) && start > 0 ? [start, Math.max(start, end)] : null;
}

interface LoadedFile {
  path: string;
  name: string;
  size: number;
  bytes: Uint8Array;
  ext: string;
  text: string | null;
  imageUrl: string | null;
}

export function FilePreviewProvider({
  workerId,
  sessionId,
  children,
}: {
  workerId: string;
  sessionId: string;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<{ path: string; hash?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [copied, setCopied] = useState(false);

  const close = useCallback(() => {
    setTarget(null);
    setError(null);
  }, []);

  const openFile = useCallback((path: string, hash?: string) => {
    setRawMode(false);
    setCopied(false);
    setTarget({ path, hash });
  }, []);

  useEffect(() => {
    if (!target) {
      setFile((prev) => {
        if (prev?.imageUrl) URL.revokeObjectURL(prev.imageUrl);
        return null;
      });
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    engine.rpc(workerId, 'files.read', { sessionId, path: target.path }).then(
      (res) => {
        if (!alive) return;
        const ext = extOf(target.path);
        const imgMime = IMAGE_MIME[ext];
        const imageUrl = imgMime ? URL.createObjectURL(new Blob([res.bytes as BlobPart], { type: imgMime })) : null;
        const text = !imageUrl && isProbablyText(res.bytes, ext)
          ? new TextDecoder('utf-8', { fatal: false }).decode(res.bytes)
          : null;
        setFile((prev) => {
          if (prev?.imageUrl) URL.revokeObjectURL(prev.imageUrl);
          return {
            path: target.path,
            name: res.name || target.path.split('/').pop() || target.path,
            size: res.bytes.byteLength,
            bytes: res.bytes,
            ext,
            text,
            imageUrl,
          };
        });
        setLoading(false);
      },
      (err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
    return () => { alive = false; };
  }, [workerId, sessionId, target]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, close]);

  const ctx = useMemo(() => ({ openFile }), [openFile]);
  const lineRange = parseLineRange(target?.hash);
  const isMarkdown = file?.ext === 'md' || file?.ext === 'markdown' || file?.ext === 'mdx';
  const isHtml = file?.ext === 'html' || file?.ext === 'htm';

  const download = () => {
    if (!file) return;
    const url = URL.createObjectURL(new Blob([file.bytes as BlobPart], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const copyPath = () => {
    if (!target) return;
    navigator.clipboard?.writeText(target.path).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <Ctx.Provider value={ctx}>
      {children}
      {target && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={file?.name ?? target.path}
          onClick={close}
        >
          <div
            className="flex h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-elev shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[14px] font-semibold text-ink">{file?.name ?? target.path.split('/').pop()}</span>
                  {lineRange && (
                    <span className="shrink-0 rounded bg-active px-1.5 py-0.5 font-mono text-[11px] text-subtle">
                      L{lineRange[0]}{lineRange[1] > lineRange[0] ? `-${lineRange[1]}` : ''}
                    </span>
                  )}
                  {file && <span className="shrink-0 text-[11.5px] text-faint">{formatBytes(file.size)}</span>}
                </div>
                <div className="truncate font-mono text-[11px] text-faint" title={target.path}>{target.path}</div>
              </div>
              {(isMarkdown || isHtml) && file?.text !== null && (
                <button
                  type="button"
                  className="btn-ghost px-2 py-1 text-[12px]"
                  onClick={() => setRawMode((v) => !v)}
                >
                  {rawMode ? '预览' : '源码'}
                </button>
              )}
              <button type="button" className="btn-ghost px-2 py-1 text-[12px]" onClick={copyPath}>
                {copied ? '已复制' : '复制路径'}
              </button>
              {file && (
                <button type="button" className="btn-ghost px-2 py-1 text-[12px]" onClick={download}>
                  下载
                </button>
              )}
              <button type="button" className="grid h-7 w-7 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink" aria-label="关闭" onClick={close}>
                <Icon name="x" size={16} />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-6">
              {loading && <div className="muted py-12 text-center text-sm">正在从机器读取文件…</div>}
              {error && <div className="rounded-lg bg-red-50 p-3 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">读取失败：{error}</div>}
              {!loading && !error && file && (
                file.imageUrl ? (
                  <div className="flex justify-center">
                    <img src={file.imageUrl} alt={file.name} className="max-h-[75vh] max-w-full rounded-lg border panel" />
                  </div>
                ) : file.text !== null ? (
                  isMarkdown && !rawMode ? (
                    <Markdown text={file.text} />
                  ) : isHtml && !rawMode ? (
                    <iframe
                      title={file.name}
                      srcDoc={file.text}
                      sandbox="allow-scripts"
                      className="h-full min-h-[70vh] w-full rounded-lg border border-line bg-white"
                    />
                  ) : (
                    <pre className="overflow-x-auto rounded-lg bg-active p-3 font-mono text-[12.5px] leading-relaxed text-ink">
                      {file.text.split('\n').map((line, i) => {
                        const ln = i + 1;
                        const hl = lineRange && ln >= lineRange[0] && ln <= lineRange[1];
                        return (
                          <div key={ln} className={`flex gap-3 px-1 ${hl ? 'bg-amber-200/40 dark:bg-amber-500/20' : ''}`}>
                            <span className="w-10 shrink-0 select-none text-right text-faint">{ln}</span>
                            <span className="whitespace-pre">{line}</span>
                          </div>
                        );
                      })}
                    </pre>
                  )
                ) : (
                  <div className="py-12 text-center">
                    <p className="muted text-sm">二进制文件（{formatBytes(file.size)}），不支持直接预览</p>
                    <button type="button" className="btn-primary mt-3" onClick={download}>下载文件</button>
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
