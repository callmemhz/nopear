// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { FilePreviewProvider } from './FilePreviewModal';
import { Markdown } from './Markdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Markdown', () => {
  it('never renders remote images as <img> (no auto-fetch)', async () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    await act(async () => { root.render(<Markdown text={'hi ![x](https://evil.example/p.png?leak=1)'} />); });
    expect(el.querySelector('img')).toBeNull();
    const a = el.querySelector('a');
    expect(a?.getAttribute('href')).toBe('https://evil.example/p.png?leak=1');
    await act(async () => { root.unmount(); });
  });

  it('stops GFM autolinks before CJK punctuation such as Chinese parentheses', async () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    await act(async () => {
      root.render(<Markdown text={'访问 http://localhost:8788/news-sources（当前浏览器停在此页，已自动导入）继续。'} />);
    });
    const a = el.querySelector('a');
    expect(a?.getAttribute('href')).toBe('http://localhost:8788/news-sources');
    expect(a?.textContent).toBe('http://localhost:8788/news-sources');
    expect(el.textContent).toBe('访问 http://localhost:8788/news-sources（当前浏览器停在此页，已自动导入）继续。');
    await act(async () => { root.unmount(); });
  });

  it('intercepts loopback links when workerId is set and leaves external links untouched', async () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    const onOpenLoopback = vi.fn();
    await act(async () => {
      root.render(
        <Markdown
          workerId="w_1"
          onOpenLoopback={onOpenLoopback}
          text={'Preview: http://localhost:5173/app?a=1 and [docs](https://example.com)'}
        />,
      );
    });
    const links = el.querySelectorAll('a');
    expect(links.length).toBe(2);
    const localLink = links[0]!;
    const extLink = links[1]!;
    expect(localLink.getAttribute('data-preview-port')).toBe('5173');
    expect(extLink.getAttribute('data-preview-port')).toBeNull();

    await act(async () => {
      localLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onOpenLoopback).toHaveBeenCalledTimes(1);
    expect(onOpenLoopback).toHaveBeenCalledWith({
      protocol: 'http',
      host: 'localhost',
      port: 5173,
      path: '/app?a=1',
    });
    await act(async () => { root.unmount(); });
  });

  it('renders editorial structure (hr, wrapped GFM tables, language-tagged code blocks without polluting textContent, and #nopear-browser links)', async () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    const md = [
      '# 标题',
      '',
      '---',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| Core | OK |',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '[🌐 打开内置浏览器](#nopear-browser)',
    ].join('\n');
    await act(async () => {
      root.render(<Markdown workerId="w_1" text={md} />);
    });
    expect(el.querySelector('hr')).not.toBeNull();
    expect(el.querySelector('.table-scroll > table')).not.toBeNull();
    const pill = el.querySelector('.code-lang-pill');
    expect(pill?.getAttribute('data-lang')).toBe('ts');
    expect(el.querySelector('pre')?.textContent).toBe('const x = 1;\n');
    const browserLink = el.querySelector('a[href="#nopear-browser"]');
    expect(browserLink?.textContent).toBe('🌐 打开内置浏览器');
    await act(async () => { root.unmount(); });
  });

  it('intercepts bare absolute (/Users/...) and workspace-relative (:line) file links for preview and Option-click Finder reveal', async () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    const onOpenTarget = vi.fn();
    const revealInFinder = vi.fn().mockResolvedValue({ ok: true, path: '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4' });
    const prevDesktop = (window as unknown as { nopearDesktop?: unknown }).nopearDesktop;
    (window as unknown as { nopearDesktop?: unknown }).nopearDesktop = {
      isDesktop: true,
      platform: 'darwin',
      openExternal: vi.fn(),
      files: {
        isLocalWorker: (wid: string) => wid === 'w_local',
        getLocalMediaUrl: () => null,
        revealInFinder,
        saveFileAs: vi.fn(),
        openInSystemApp: vi.fn(),
      },
    };

    try {
      const md = [
        '- [moto-draft-v2.mp4](/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4)（1080p 原片）',
        '- [llm.ts:111](packages/contracts/src/llm.ts:111)',
      ].join('\n');

      await act(async () => {
        root.render(
          <FilePreviewProvider workerId="w_local" sessionId="s_1" onOpenTarget={onOpenTarget}>
            <Markdown workerId="w_local" baseDir="/Users/zhaohe/makeplay" text={md} />
          </FilePreviewProvider>,
        );
      });

      const links = el.querySelectorAll('a');
      expect(links.length).toBe(2);
      expect(links[0]!.getAttribute('data-file-path')).toBe(
        '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4',
      );
      expect(links[1]!.getAttribute('data-file-path')).toBe(
        '/Users/zhaohe/makeplay/packages/contracts/src/llm.ts',
      );

      // Option-click directly reveals in macOS Finder
      await act(async () => {
        links[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true }),
        );
      });
      expect(revealInFinder).toHaveBeenCalledWith({
        workerId: 'w_local',
        sourcePath: '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4',
        name: 'moto-draft-v2.mp4',
      });
      expect(onOpenTarget).not.toHaveBeenCalled();

      // Normal click opens in right-side FileViewerPane (in desktop mode useWorkbench.openFileViewer runs; test non-desktop below)
      delete (window as unknown as { nopearDesktop?: unknown }).nopearDesktop;
      await act(async () => {
        root.render(
          <FilePreviewProvider workerId="w_local" sessionId="s_1" onOpenTarget={onOpenTarget}>
            <Markdown workerId="w_local" baseDir="/Users/zhaohe/makeplay" text={md} />
          </FilePreviewProvider>,
        );
      });
      const refreshedLinks = el.querySelectorAll('a');
      await act(async () => {
        refreshedLinks[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        refreshedLinks[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });
      expect(onOpenTarget).toHaveBeenCalledTimes(2);
      expect(onOpenTarget).toHaveBeenNthCalledWith(1, {
        kind: 'path',
        workerId: 'w_local',
        sessionId: 's_1',
        path: '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4',
      });
      expect(onOpenTarget).toHaveBeenNthCalledWith(2, {
        kind: 'path',
        workerId: 'w_local',
        sessionId: 's_1',
        path: '/Users/zhaohe/makeplay/packages/contracts/src/llm.ts',
        hash: '#L111',
      });
    } finally {
      if (prevDesktop !== undefined) {
        (window as unknown as { nopearDesktop?: unknown }).nopearDesktop = prevDesktop;
      } else {
        delete (window as unknown as { nopearDesktop?: unknown }).nopearDesktop;
      }
      await act(async () => { root.unmount(); });
    }
  });
});
