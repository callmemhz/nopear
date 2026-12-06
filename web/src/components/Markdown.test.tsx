// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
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

  it('adds a one-click copy button to fenced code blocks', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const el = document.createElement('div');
    const root = createRoot(el);
    await act(async () => {
      root.render(<Markdown text={'```ts\nconst x = 1;\nconsole.log(x);\n```'} />);
    });
    const btn = el.querySelector<HTMLButtonElement>('button[aria-label="复制代码"]')!;
    expect(btn).not.toBeNull();
    await act(async () => { btn.click(); });
    expect(writeText).toHaveBeenCalledWith('const x = 1;\nconsole.log(x);');
    expect(btn.textContent).toContain('已复制');
    await act(async () => { root.unmount(); });
  });
});
