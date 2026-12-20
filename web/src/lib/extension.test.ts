import { describe, expect, it } from 'vitest';
import {
  formatExtensionPageClip,
  getExtensionRelayEnabled,
  onExtensionEvent,
  setExtensionRelayEnabled,
  subscribeExtensionRelayEnabled,
} from './extension';

describe('Chrome Extension Web Bridge Helpers', () => {
  it('formats webpage link clips, selected text blockquotes, and War Room excerpts cleanly', () => {
    const simple = formatExtensionPageClip({
      title: 'Vite [Guide]   Docs',
      url: 'https://vite.dev/guide/',
    });
    expect(simple).toBe('📎 [Vite ［Guide］ Docs](https://vite.dev/guide/)');

    const withSelection = formatExtensionPageClip({
      title: 'Issue #42',
      url: 'https://github.com/org/repo/issues/42',
      selectionText: 'First line\nSecond line',
    });
    expect(withSelection).toBe(
      '📎 [Issue #42](https://github.com/org/repo/issues/42)\n> First line\n> Second line',
    );

    const withExcerpt = formatExtensionPageClip({
      title: 'Prod Alert',
      url: 'https://grafana.example.com/d/1',
      textExcerpt: 'CPU 98%\n502 Bad Gateway',
      includeExcerpt: true,
    });
    expect(withExcerpt).toMatch(/```text\nCPU 98%\n502 Bad Gateway\n```/);
  });

  it('persists and broadcasts extension real-tab relay toggle changes', () => {
    const observed: boolean[] = [];
    const off = subscribeExtensionRelayEnabled((v) => observed.push(v));
    setExtensionRelayEnabled(false);
    expect(getExtensionRelayEnabled()).toBe(false);
    setExtensionRelayEnabled(true);
    expect(getExtensionRelayEnabled()).toBe(true);
    off();
    expect(observed).toEqual([false, true]);
  });

  it('acknowledges inbound runtime events with { handled: true } so background queue avoids duplicate clips', () => {
    const listeners = new Set<(msg: unknown, sender?: unknown, sendResponse?: (res: unknown) => void) => void>();
    const g = globalThis as unknown as { chrome?: unknown };
    const prevChrome = g.chrome;
    g.chrome = {
      runtime: {
        id: 'test-ext-id',
        onMessage: {
          addListener: (fn: (msg: unknown, sender?: unknown, sendResponse?: (res: unknown) => void) => void) =>
            listeners.add(fn),
          removeListener: (fn: (msg: unknown, sender?: unknown, sendResponse?: (res: unknown) => void) => void) =>
            listeners.delete(fn),
        },
      },
    };

    try {
      const received: unknown[] = [];
      const off = onExtensionEvent((ev) => received.push(ev));
      let ack: unknown = null;
      for (const fn of listeners) {
        fn(
          {
            type: 'nopear:ext:event',
            event: { kind: 'clip', mode: 'page', title: 'Test', url: 'https://example.com' },
          },
          {},
          (res) => {
            ack = res;
          },
        );
      }
      off();
      expect(received).toHaveLength(1);
      expect(ack).toEqual({ handled: true });
    } finally {
      g.chrome = prevChrome;
    }
  });
});
