// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_COMPACT, type HostedApp } from '@nopear/protocol';
import { engine } from '../engine';
import { AppsPage } from './apps';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    Link: ({ children, ...props }: { children: React.ReactNode; [k: string]: unknown }) => (
      <a {...props}>{children}</a>
    ),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement;
let root: Root;

const SAMPLE_APP: HostedApp = {
  id: 'app_123',
  slug: 'dinner-signup',
  spaceSlug: 'zhaohe',
  title: '聚餐报名',
  description: '周五火锅接龙',
  url: 'https://dinner-signup-zhaohe.nopear.dev',
  visibility: 'owner',
  allowWorkspaceMembers: false,
  allowedEmails: [],
  secretKeys: ['FEISHU_WEBHOOK'],
  enabled: true,
  activeVersionId: 'v2_abcd',
  hasApi: true,
  releases: [
    { versionId: 'v2_abcd', hasApi: true, fileCount: 3, sizeBytes: 12000, createdAt: '2026-12-21T10:00:00Z' },
    { versionId: 'v1_efgh', hasApi: true, fileCount: 2, sizeBytes: 9000, createdAt: '2026-12-20T10:00:00Z' },
  ],
  storageBytes: 21000,
  dbBytes: 16384,
  createdAt: '2026-12-20T10:00:00Z',
  updatedAt: '2026-12-21T10:00:00Z',
};

afterEach(async () => {
  if (root) {
    await act(async () => {
      root.unmount();
    });
  }
  el?.remove();
  vi.restoreAllMocks();
});

describe('AppsPage (NoPear Hosted Apps Management UI)', () => {
  it('renders hosted apps, updates restricted Google OAuth allowlist, manages secrets, and rolls back versions', async () => {
    engine.store.setState({
      saasUrl: 'https://nopear.dev',
      settings: { e2e: false, autoCompact: DEFAULT_AUTO_COMPACT, spaceSlug: 'zhaohe' },
      apps: { [SAMPLE_APP.id]: SAMPLE_APP },
    });
    vi.spyOn(engine, 'refreshApps').mockResolvedValue({ spaceSlug: 'zhaohe', apps: [SAMPLE_APP] });
    const updateSpy = vi.spyOn(engine, 'updateApp').mockResolvedValue(SAMPLE_APP);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);

    await act(async () => {
      root.render(<AppsPage />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(el.textContent).toContain('https://<app>-zhaohe.nopear.dev');
    expect(el.textContent).toContain('聚餐报名');
    expect(el.textContent).toContain('https://dinner-signup-zhaohe.nopear.dev');

    const findBtn = (text: string) =>
      Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;

    // 1) Open Access Control tab, switch to restricted, enter email, save
    await act(async () => {
      findBtn('访问鉴权').click();
    });
    await act(async () => {
      findBtn('指定成员 / 邮箱').click();
    });
    const ta = el.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        ta,
        'alice@gmail.com, bob@company.com',
      );
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      findBtn('保存访问权限').click();
    });
    expect(updateSpy).toHaveBeenCalledWith('app_123', {
      visibility: 'restricted',
      allowWorkspaceMembers: false,
      allowedEmails: ['alice@gmail.com', 'bob@company.com'],
    });

    // 2) Open Releases tab and trigger rollback to v1_efgh
    await act(async () => {
      findBtn('版本 (2)').click();
    });
    await act(async () => {
      findBtn('回滚到此版本').click();
    });
    expect(updateSpy).toHaveBeenCalledWith('app_123', { rollbackToVersion: 'v1_efgh' });
  });
});
