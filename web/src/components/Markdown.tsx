import { isValidElement, memo, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  parseLoopbackUrl,
  parseMarkdownFileHref,
  resolveAgainstBaseDir,
  type LoopbackTarget,
} from '@nopear/core';
import { engine } from '../engine';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { openRemoteBrowser, openRemotePreview } from '../lib/preview';
import { reportError } from '../routes/root';
import { useWorkbench } from '../workbench/splitTree';
import { CopyButton } from './CopyButton';
import { useFilePreview } from './FilePreviewModal';
import { useOpenLinkedSession } from './LinkedSessionCard';

const CJK_STOP_RE = /[（）【】「」『』《》〈〉，。、；：！？“”‘’…—\u3000]/;

function allowFileUrlTransform(url: string): string {
  if (/^file:\/\//i.test(url)) return url;
  if (url === '#nopear-browser' || /^nopear:\/\/browser\b/i.test(url)) return url;
  if (/^#nopear-session:/i.test(url) || /^#local_[0-9a-f-]+$/i.test(url) || /^conversation:\/\/[0-9a-f-]+$/i.test(url)) return url;
  if (parseMarkdownFileHref(url)) return url;
  return defaultUrlTransform(url);
}

function parseLinkedSessionHref(
  href: string | undefined,
  fallbackWorkerId?: string,
): { workerId: string; sessionId: string } | null {
  if (!href) return null;
  if (href.startsWith('#nopear-session:')) {
    const rest = href.slice('#nopear-session:'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const wid = decodeURIComponent(rest.slice(0, slash));
      const sid = decodeURIComponent(rest.slice(slash + 1));
      if (wid && sid) return { workerId: wid, sessionId: sid };
    }
  }
  const localMatch = /^#local_([0-9a-f-]+)$/i.exec(href);
  if (localMatch?.[1] && fallbackWorkerId) {
    return { workerId: fallbackWorkerId, sessionId: `cli_ccd_${localMatch[1]}` };
  }
  const agyMatch = /^conversation:\/\/([0-9a-f-]+)$/i.exec(href);
  if (agyMatch?.[1] && fallbackWorkerId) {
    return { workerId: fallbackWorkerId, sessionId: `cli_agy_${agyMatch[1]}` };
  }
  return null;
}

interface MdNode {
  type: string;
  url?: string;
  title?: string | null;
  value?: string;
  children?: MdNode[];
}

function isAutolink(node: MdNode, raw: string): boolean {
  if (!node.url || node.title != null) return false;
  if (node.url === raw) return true;
  if (raw.startsWith('www.') && node.url === `http://${raw}`) return true;
  try {
    if (decodeURI(node.url) === raw) return true;
    if (raw.startsWith('www.') && decodeURI(node.url) === `http://${raw}`) return true;
  } catch { /* ignore malformed URI */ }
  return false;
}

/**
 * remark-gfm autolink literals only stop at ASCII whitespace / `<`, so bare URLs followed by
 * CJK punctuation like `http://localhost:8788/foo（说明）` swallow the trailing Chinese text.
 * Split those autolink nodes at the first CJK punctuation character into `[link, text]`.
 */
function remarkTrimCjkAutolinks() {
  const visit = (node: MdNode) => {
    const kids = node.children;
    if (!kids) return;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i]!;
      if (child.type === 'link' && child.children?.length === 1 && child.children[0]?.type === 'text') {
        const textNode = child.children[0]!;
        const raw = textNode.value ?? '';
        if (isAutolink(child, raw)) {
          const cut = raw.search(CJK_STOP_RE);
          if (cut > 0) {
            const head = raw.slice(0, cut);
            const tail = raw.slice(cut);
            child.url = raw.startsWith('www.') && child.url?.startsWith('http://') ? `http://${head}` : head;
            textNode.value = head;
            kids.splice(i + 1, 0, { type: 'text', value: tail });
            i++;
            continue;
          }
        }
      }
      visit(child);
    }
  };
  return (tree: MdNode) => visit(tree);
}

/** Markdown images are NEVER auto-fetched (a remote URL could exfiltrate data); render a link instead. */
function SafeImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const href = typeof src === 'string' ? src : '';
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 rounded-md border bg-elev/70 px-2 py-0.5 text-xs no-underline panel hover:bg-hover" title={href}>
      🖼 {alt || '图片'}（点击打开）
    </a>
  );
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function extractCodeLang(node: ReactNode): string {
  if (isValidElement<{ className?: string }>(node)) {
    const cls = node.props.className ?? '';
    const m = /\blanguage-([a-zA-Z0-9_+-]+)/.exec(cls);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return '';
}

function CodeBlock({ children, className = '', ...rest }: React.HTMLAttributes<HTMLPreElement>) {
  const code = extractText(children).replace(/\n$/, '');
  const lang = extractCodeLang(children);
  return (
    <div className="group/code relative my-3">
      {lang && (
        <span
          aria-hidden="true"
          data-lang={lang}
          className="code-lang-pill pointer-events-none absolute right-2.5 top-2 select-none font-mono text-[10.5px] uppercase tracking-wider text-faint transition-opacity group-hover/code:opacity-0"
        />
      )}
      <pre {...rest} className={`!my-0 ${className}`}>{children}</pre>
      {code && (
        <div className="absolute right-2 top-2 transition-opacity focus-within:opacity-100 group-hover/code:opacity-100 [@media(hover:hover)]:opacity-0">
          <CopyButton
            text={code}
            label="复制"
            title="复制代码"
            ariaLabel="复制代码"
            className="border border-line bg-elev/90 px-2 py-1 shadow-sm backdrop-blur-sm"
          />
        </div>
      )}
    </div>
  );
}

export const Markdown = memo(function Markdown({
  text,
  workerId,
  baseDir,
  onOpenLoopback,
}: {
  text: string;
  workerId?: string;
  baseDir?: string;
  onOpenLoopback?: (target: LoopbackTarget) => void;
}) {
  const filePreview = useFilePreview();
  const openLinked = useOpenLinkedSession();
  const desktopFiles = getDesktopBridge()?.files;
  return (
    <div className="prose-chat break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkTrimCjkAutolinks]}
        urlTransform={allowFileUrlTransform}
        components={{
          a: ({ node: _n, href, children, onClick, ...p }) => {
            const linkedTarget = parseLinkedSessionHref(href, workerId);
            if (linkedTarget) {
              return (
                <a
                  {...p}
                  href={href}
                  title="点击跳转到关联会话（⌘单击在右侧分屏打开）"
                  onClick={(e) => {
                    onClick?.(e);
                    e.preventDefault();
                    openLinked(linkedTarget, e.metaKey ? { split: 'horizontal' } : undefined);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent/10 px-1.5 py-0.2 font-medium text-accent no-underline hover:bg-accent/20"
                >
                  {children}
                </a>
              );
            }
            if (workerId && (href === '#nopear-browser' || (href && /^nopear:\/\/browser\b/i.test(href)))) {
              return (
                <a
                  {...p}
                  href="#nopear-browser"
                  title="在此会话内展开内置浏览器"
                  onClick={(e) => {
                    onClick?.(e);
                    e.preventDefault();
                    const caller = filePreview?.sessionId
                      ? { workerId, sessionId: filePreview.sessionId }
                      : undefined;
                    void openRemoteBrowser(workerId, caller ? { caller } : undefined);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent/10 px-2 py-0.5 font-medium text-accent no-underline hover:bg-accent/20"
                >
                  {children}
                </a>
              );
            }
            const loopback = workerId ? parseLoopbackUrl(href) : null;
            if (loopback) {
              return (
                <a
                  {...p}
                  href={href}
                  target="_blank"
                  rel="noreferrer noopener"
                  data-preview-port={String(loopback.port)}
                  title={`通过 NoPear 隧道打开远程机器 localhost:${loopback.port}`}
                  onClick={(e) => {
                    onClick?.(e);
                    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    if (onOpenLoopback) onOpenLoopback(loopback);
                    else void openRemotePreview(workerId!, loopback.port, loopback.path);
                  }}
                >
                  {children}
                </a>
              );
            }
            const localFile = parseMarkdownFileHref(href);
            const effectiveWorkerId = filePreview?.workerId ?? workerId;
            if (localFile && (filePreview || (isDesktopApp() && effectiveWorkerId))) {
              const sessionCwd =
                !baseDir && filePreview?.sessionId
                  ? engine.store.getState().sessions[filePreview.workerId]?.[filePreview.sessionId]?.cwd
                  : undefined;
              const resolvedPath = resolveAgainstBaseDir(baseDir ?? sessionCwd, localFile.path);
              const isLocalDesktop = Boolean(
                effectiveWorkerId && desktopFiles?.isLocalWorker(effectiveWorkerId),
              );
              return (
                <a
                  {...p}
                  href={`#file:${encodeURIComponent(resolvedPath)}${localFile.hash ?? ''}`}
                  data-file-path={resolvedPath}
                  title={
                    isLocalDesktop
                      ? `点击在右侧预览 · ⌥单击在访达中显示：${resolvedPath}`
                      : `在 NoPear 中预览：${resolvedPath}`
                  }
                  onClick={(e) => {
                    onClick?.(e);
                    e.preventDefault();
                    if (e.altKey && isLocalDesktop && effectiveWorkerId && desktopFiles) {
                      void desktopFiles
                        .revealInFinder({
                          workerId: effectiveWorkerId,
                          sourcePath: resolvedPath,
                          name: localFile.name,
                        })
                        .then((res) => {
                          if (!res.ok && res.error) reportError(new Error(res.error));
                        });
                      return;
                    }
                    if (filePreview) {
                      filePreview.openFile(resolvedPath, localFile.hash);
                    } else if (effectiveWorkerId) {
                      useWorkbench.getState().openFileViewer({
                        kind: 'path',
                        workerId: effectiveWorkerId,
                        sessionId: '',
                        path: resolvedPath,
                        ...(localFile.hash ? { hash: localFile.hash } : {}),
                      });
                    }
                  }}
                >
                  {children}
                </a>
              );
            }
            return <a {...p} href={href} target="_blank" rel="noreferrer noopener" onClick={onClick}>{children}</a>;
          },
          img: ({ node: _n, src, alt }) => <SafeImage src={src} alt={alt} />,
          pre: ({ node: _n, ...p }) => <CodeBlock {...p} />,
          table: ({ node: _n, children, ...p }) => (
            <div className="table-scroll">
              <table {...p}>{children}</table>
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
