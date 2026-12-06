import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons';
import { useUnreadCount } from '../lib/notifications';

export interface MobileNavContextValue {
  open: boolean;
  setOpen: (v: boolean) => void;
  toggle: () => void;
  close: () => void;
}

const noop = () => {};
const FALLBACK: MobileNavContextValue = { open: false, setOpen: noop, toggle: noop, close: noop };
const MobileNavContext = createContext<MobileNavContextValue>(FALLBACK);

export function MobileNavProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  const value = useMemo(() => ({ open, setOpen, toggle, close }), [open, toggle, close]);
  return <MobileNavContext.Provider value={value}>{children}</MobileNavContext.Provider>;
}

export function useMobileNav(): MobileNavContextValue {
  return useContext(MobileNavContext);
}

/** Hamburger trigger for opening the navigation drawer on mobile (< md). Hidden on desktop. */
export function MobileMenuButton({ className = '' }: { className?: string }) {
  const { open, toggle } = useMobileNav();
  const unread = useUnreadCount();
  return (
    <button
      type="button"
      className={`btn-icon relative md:hidden ${className}`}
      aria-label="打开导航菜单"
      aria-expanded={open}
      title={unread > 0 ? `导航菜单（${unread} 个未读）` : '导航菜单'}
      onClick={toggle}
    >
      <Icon name="menu" size={19} />
      {unread > 0 && (
        <span
          data-testid="mobile-unread-badge"
          className="absolute right-0.5 top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-none text-white"
        >
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </button>
  );
}

/**
 * Slide-over drawer rendered in a portal with backdrop dismiss, Escape key handling, and safe-area padding.
 * Used for the mobile navigation sidebar (left) and compact-viewport session side panel (right).
 */
export function Drawer({
  open,
  onClose,
  side = 'left',
  label,
  widthClass = 'w-[min(86vw,320px)]',
  children,
}: {
  open: boolean;
  onClose: () => void;
  side?: 'left' | 'right';
  label: string;
  widthClass?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-testid={`drawer-${side}`}
      className={`fixed inset-0 z-50 flex ${side === 'right' ? 'justify-end' : 'justify-start'} bg-black/40 backdrop-blur-[1px]`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`surface safe-top safe-bottom flex h-full max-w-full flex-col shadow-2xl ${widthClass} ${
          side === 'left' ? 'border-r panel' : 'border-l panel'
        }`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
