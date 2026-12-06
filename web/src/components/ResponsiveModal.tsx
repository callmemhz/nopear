import { useEffect, type ReactNode } from 'react';
import { Icon } from './Icons';

/**
 * Responsive dialog primitive:
 * - Desktop (>= md): centered modal card with backdrop blur.
 * - Mobile (< md): bottom sheet with grab handle, rounded top corners, max-h-[90dvh], and safe-area-bottom.
 */
export function ResponsiveModal({
  onClose,
  title,
  maxWidth = 'max-w-xl',
  zIndex = 'z-40',
  testId,
  containerProps,
  containerClassName = '',
  children,
}: {
  onClose: () => void;
  title?: ReactNode;
  maxWidth?: string;
  zIndex?: string;
  testId?: string;
  containerProps?: React.HTMLAttributes<HTMLDivElement>;
  containerClassName?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      className={`fixed inset-0 ${zIndex} flex items-end justify-center bg-black/40 backdrop-blur-sm md:items-start md:p-6 md:pt-[10vh]`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid={testId}
        {...containerProps}
        onMouseDown={(e) => {
          e.stopPropagation();
          containerProps?.onMouseDown?.(e);
        }}
        className={`card safe-bottom flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-b-none rounded-t-2xl shadow-2xl md:max-h-[80dvh] md:rounded-xl ${maxWidth} ${containerClassName}`}
      >
        <div className="flex shrink-0 justify-center pb-1 pt-2 md:hidden" aria-hidden="true">
          <div className="h-1 w-10 rounded-full bg-line-strong" />
        </div>
        {title !== undefined && (
          <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-2 md:px-5 md:pt-4">
            <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{title}</h2>
            <button type="button" className="btn-icon h-8 w-8" aria-label="关闭" title="关闭" onClick={onClose}>
              <Icon name="x" size={16} />
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-1 md:px-5 md:pb-5">
          {children}
        </div>
      </div>
    </div>
  );
}
