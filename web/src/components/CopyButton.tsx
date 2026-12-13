import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons';

export async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to legacy fallback */ }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

/** Reusable one-click copy button with brief "已复制" feedback. */
export function CopyButton({
  text,
  label,
  title = '复制',
  ariaLabel = title,
  className = '',
  iconSize = 13,
}: {
  text: string;
  label?: string;
  title?: string;
  ariaLabel?: string;
  className?: string;
  iconSize?: number;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onCopy = async () => {
    const ok = await writeClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      title={copied ? '已复制' : title}
      aria-label={copied ? '已复制' : ariaLabel}
      onClick={() => void onCopy()}
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] transition-colors ${
        copied ? 'text-emerald-600 dark:text-emerald-400' : 'text-subtle hover:bg-hover hover:text-ink'
      } ${className}`}
    >
      <Icon name={copied ? 'check' : 'copy'} size={iconSize} />
      {label !== undefined && <span>{copied ? '已复制' : label}</span>}
    </button>
  );
}
