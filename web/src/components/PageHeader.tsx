import type { ReactNode } from 'react';
import { isDesktopApp } from '../lib/desktop';
import { useWorkbench } from '../workbench/splitTree';
import { MobileMenuButton } from './Drawer';

/**
 * Shared top bar for full-height routes (Board, Memory, etc.) and mobile headers on scrolling pages.
 * Automatically renders the mobile navigation drawer trigger below `md`.
 */
export function PageHeader({
  title,
  subtitle,
  leading,
  actions,
  mobileOnly = false,
  className = '',
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  leading?: ReactNode;
  actions?: ReactNode;
  /** When true, only renders below `md` (useful for pages that have a large hero header on desktop). */
  mobileOnly?: boolean;
  className?: string;
}) {
  const desktop = isDesktopApp();
  const sidebarOpen = useWorkbench((s) => s.sidebarOpen);
  const needsTrafficClearance = desktop && !sidebarOpen;

  return (
    <header
      className={`panel safe-top flex min-h-12 shrink-0 items-center gap-2 border-b bg-app/95 px-3 py-1.5 backdrop-blur-sm md:px-4 ${
        desktop ? 'app-drag' : ''
      } ${needsTrafficClearance ? 'md:pl-[78px]' : ''} ${mobileOnly ? 'md:hidden' : ''} ${className}`}
    >
      <div className="app-no-drag flex items-center gap-2">
        <MobileMenuButton />
        {leading}
      </div>
      {(title !== undefined || subtitle !== undefined) && (
        <div className="min-w-0 flex-1">
          {title !== undefined && <div className="truncate text-sm font-semibold">{title}</div>}
          {subtitle !== undefined && <div className="muted truncate text-[11px]">{subtitle}</div>}
        </div>
      )}
      {actions && <div className="app-no-drag flex shrink-0 items-center gap-1.5">{actions}</div>}
    </header>
  );
}

/** Standard scrolling page shell with responsive horizontal/vertical padding and bottom safe-area inset. */
export function PageContainer({
  children,
  maxWidth = 'max-w-4xl',
  className = '',
}: {
  children: ReactNode;
  maxWidth?: string;
  className?: string;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={`safe-bottom mx-auto ${maxWidth} px-4 py-5 md:px-6 md:py-10 ${className}`}>
        {children}
      </div>
    </div>
  );
}
