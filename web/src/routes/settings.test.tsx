// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DEFAULT_AUTO_COMPACT, type AllowlistEntry } from '@nopear/protocol';
import { engine } from '../engine';
import { ApiProvidersSection } from '../components/ApiProvidersSection';
import { dotStore } from '../lib/dotStore';
import { DotFloatingToggle, Members } from './settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ME = { id: 'u1', email: 'boss@x.com' };
let el: HTMLDivElement;
let root: Root;
async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(<QueryClientProvider client={qc}><Members /></QueryClientProvider>); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const button = (text: string, scope: ParentNode = el) => Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.includes(text));

const entry = (email: string, role: 'admin' | 'member'): AllowlistEntry => ({ email, role, addedBy: 'bootstrap', createdAt: '2026-10-11T00:00:00Z' });

afterEach(async () => {
  await act(async () => { root.unmount(); });
  el.remove();
  vi.restoreAllMocks();
});

describe('Settings → 成员 (login allowlist)', () => {
  it('access null → renders nothing', async () => {
    engine.store.setState({ user: ME, access: null });
    const list = vi.spyOn(engine, 'listAllowlist');
    await render();
    expect(el.textContent).toBe('');
    expect(list).not.toHaveBeenCalled();
  });

  it('member → renders nothing', async () => {
    engine.store.setState({ user: ME, access: { role: 'member', allowlistEnabled: true } });
    const list = vi.spyOn(engine, 'listAllowlist');
    await render();
    expect(el.textContent).toBe('');
    expect(list).not.toHaveBeenCalled();
  });

  it('open mode → notice + enable button that makes me admin', async () => {
    engine.store.setState({ user: ME, access: { role: null, allowlistEnabled: false } });
    const put = vi.spyOn(engine, 'putAllowlist').mockResolvedValue(entry(ME.email, 'admin'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await render();
    expect(el.textContent).toContain('白名单未启用：任何人都能登录');
    await act(async () => { button('启用白名单（把我设为管理员）')!.click(); });
    expect(put).toHaveBeenCalledWith('boss@x.com', 'admin');
  });

  it('admin → points to the admin console (members are managed there)', async () => {
    engine.store.setState({ user: ME, access: { role: 'admin', allowlistEnabled: true } });
    const list = vi.spyOn(engine, 'listAllowlist');
    await render();
    expect(el.querySelector('a[href="/admin"]')?.textContent).toContain('管理后台');
    expect(list).not.toHaveBeenCalled();
  });
});

describe('Settings → NoPear API 模型密钥（跟随账号）', () => {
  it('saves OpenRouter API key to account settings and offers 1-click import of local machine keys', async () => {
    engine.store.setState({
      user: ME,
      settings: { e2e: false, autoCompact: DEFAULT_AUTO_COMPACT },
      machines: { w1: { workerId: 'w1', label: 'Mac', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' } },
      machineConn: { w1: 'online' },
    });
    vi.spyOn(engine, 'inspectMachineProviders').mockResolvedValue({
      workerId: 'w1',
      accountProviders: [],
      localCandidates: [
        {
          id: 'xmax',
          name: 'xmax',
          api: 'anthropic-messages',
          baseUrl: 'https://api-token.xmax.com',
          hasKey: true,
          keyHint: 'sk-••••9999',
          enabled: true,
          models: [{ id: 'claude-opus-5-5' }],
        },
      ],
    });
    const saveSpy = vi.spyOn(engine, 'saveApiProviders').mockResolvedValue({
      e2e: false,
      autoCompact: DEFAULT_AUTO_COMPACT,
      apiProviders: [
        {
          id: 'openrouter',
          name: 'OpenRouter',
          api: 'openai-completions',
          baseUrl: 'https://openrouter.ai/api/v1',
          hasKey: true,
          keyHint: 'sk-or-••••1234',
          enabled: true,
          models: [],
        },
      ],
    });
    const importSpy = vi.spyOn(engine, 'importLocalProvidersToAccount').mockResolvedValue({
      e2e: false,
      autoCompact: DEFAULT_AUTO_COMPACT,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root.render(<QueryClientProvider client={qc}><ApiProvidersSection /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(el.textContent).toContain('检测到当前机器已有 1 项本地密钥（xmax）');
    await act(async () => { button('一键同步到账号')!.click(); });
    expect(importSpy).toHaveBeenCalledWith('w1', ['xmax']);

    // Add OpenRouter channel via template
    await act(async () => { button('+ OpenRouter')!.click(); });
    const pwdInput = el.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pwdInput, 'sk-or-v1-test1234');
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { button('保存渠道到账号')!.click(); });
    expect(saveSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'openrouter',
        apiKey: 'sk-or-v1-test1234',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
    ]);
  });
});

describe('Settings → 桌面 Dot 悬浮窗开关', () => {
  it('toggles macOS desktop floating Dot window via window.nopearDesktop.dot.setEnabled', async () => {
    const prevDesktop = window.nopearDesktop;
    let enabled = true;
    const setEnabled = vi.fn(async (next: boolean) => {
      enabled = next;
      return { enabled, visible: enabled };
    });
    window.nopearDesktop = {
      isDesktop: true,
      platform: 'darwin',
      dot: {
        resize: () => {},
        openInWorkbench: () => {},
        getState: async () => ({ enabled, visible: enabled }),
        setEnabled,
        toggleDrawer: () => {},
        onTrigger: () => () => {},
        onStateChange: () => () => {},
      },
    } as unknown as typeof window.nopearDesktop;

    try {
      el = document.createElement('div');
      document.body.appendChild(el);
      root = createRoot(el);
      await act(async () => {
        root.render(<DotFloatingToggle />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(el.textContent).toContain('桌面 Dot 悬浮窗');
      const checkbox = el.querySelector('[data-testid="settings-dot-floating-toggle"]') as HTMLInputElement;
      expect(checkbox.checked).toBe(true);

      await act(async () => {
        checkbox.click();
      });
      expect(setEnabled).toHaveBeenCalledWith(false);
      expect(checkbox.checked).toBe(false);
      expect(el.textContent).toContain('已关闭');
    } finally {
      window.nopearDesktop = prevDesktop;
    }
  });

  it('toggles Web floating Dot widget via dotStore when not in desktop app', async () => {
    dotStore.setState({ webFloatingEnabled: true });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root.render(<DotFloatingToggle />);
    });

    const checkbox = el.querySelector('[data-testid="settings-dot-floating-toggle"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    await act(async () => {
      checkbox.click();
    });
    expect(dotStore.getState().webFloatingEnabled).toBe(false);
  });
});
