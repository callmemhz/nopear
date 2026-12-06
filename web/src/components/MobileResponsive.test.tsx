// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Drawer, MobileMenuButton, MobileNavProvider, useMobileNav } from './Drawer';
import { ResponsiveModal } from './ResponsiveModal';
import { PageHeader } from './PageHeader';
import { useIsMobile } from '../lib/useMediaQuery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(node: React.ReactNode) {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root!.render(node); });
}

afterEach(async () => {
  if (root) { await act(async () => { root!.unmount(); }); root = null; }
  if (el) { el.remove(); el = null; }
  vi.restoreAllMocks();
});

describe('Mobile responsive primitives', () => {
  it('MobileMenuButton toggles Drawer via MobileNavProvider and closes on Escape or backdrop', async () => {
    function Demo() {
      const { open, close } = useMobileNav();
      return (
        <>
          <PageHeader title="测试页" />
          <Drawer open={open} onClose={close} side="left" label="导航菜单">
            <div>抽屉内容</div>
          </Drawer>
        </>
      );
    }

    await render(<MobileNavProvider><Demo /></MobileNavProvider>);
    expect(document.querySelector('[data-testid="drawer-left"]')).toBeNull();

    const trigger = el!.querySelector<HTMLButtonElement>('button[aria-label="打开导航菜单"]')!;
    await act(async () => { trigger.click(); });
    expect(document.querySelector('[data-testid="drawer-left"]')?.textContent).toContain('抽屉内容');

    // Escape closes drawer
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(document.querySelector('[data-testid="drawer-left"]')).toBeNull();

    // Open again and click backdrop
    await act(async () => { trigger.click(); });
    const backdrop = document.querySelector<HTMLDivElement>('[data-testid="drawer-left"]')!;
    await act(async () => { backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(document.querySelector('[data-testid="drawer-left"]')).toBeNull();
  });

  it('ResponsiveModal renders title, body and dismisses via close button or Escape', async () => {
    const onClose = vi.fn();
    await render(
      <ResponsiveModal title="新建会话" onClose={onClose} testId="modal-body">
        <p>表单内容</p>
      </ResponsiveModal>,
    );
    expect(el!.querySelector('[data-testid="modal-body"]')?.textContent).toContain('新建会话');
    expect(el!.querySelector('[data-testid="modal-body"]')?.textContent).toContain('表单内容');

    await act(async () => { el!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('useIsMobile reacts to matchMedia changes', async () => {
    let listener: ((e: MediaQueryListEvent) => void) | null = null;
    let current = true;
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: current,
      media: query,
      addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => { listener = cb; },
      removeEventListener: () => { listener = null; },
    })));

    function Probe() {
      const mobile = useIsMobile();
      return <span data-testid="probe">{mobile ? 'mobile' : 'desktop'}</span>;
    }

    await render(<Probe />);
    expect(el!.querySelector('[data-testid="probe"]')?.textContent).toBe('mobile');

    current = false;
    await act(async () => { listener?.({ matches: false } as MediaQueryListEvent); });
    expect(el!.querySelector('[data-testid="probe"]')?.textContent).toBe('desktop');

    vi.unstubAllGlobals();
  });

  it('MobileMenuButton renders safely outside MobileNavProvider', async () => {
    await render(<MobileMenuButton />);
    const btn = el!.querySelector<HTMLButtonElement>('button[aria-label="打开导航菜单"]')!;
    await act(async () => { btn.click(); });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
  });
});
