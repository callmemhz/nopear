import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const CJK_STOP_RE = /[（）【】「」『』《》〈〉，。、；：！？“”‘’…—\u3000]/;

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
    <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs panel" title={href}>
      🖼 {alt || '图片'}（点击打开）
    </a>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-chat break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkTrimCjkAutolinks]}
        components={{
          a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer noopener" />,
          img: ({ node: _n, src, alt }) => <SafeImage src={src} alt={alt} />,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
