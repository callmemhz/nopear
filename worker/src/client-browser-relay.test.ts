import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { MachineEvent } from '@nopear/protocol';
import { ClientBrowserRelay } from './client-browser-relay';
import { createBrowserTool } from './agent/tools/browser';

describe('ClientBrowserRelay & remote-worker → client BrowserPane routing', () => {
  it('blocks silent headless fallback when no desktop client BrowserPane is online (anti-fraud protection)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-client-browser-'));
    try {
      const relay = new ClientBrowserRelay();
      const tool = createBrowserTool({ nopearHome: dir, clientBrowser: relay });
      const res = await tool.execute('tc_offline', { action: 'navigate', url: 'https://ads.tiktok.com' });
      assert.equal(res.isError, true);
      assert.equal(res.content[0]?.type, 'text');
      if (res.content[0]?.type === 'text') {
        assert.match(res.content[0].text, /NoPear\.app/);
        assert.match(res.content[0].text, /风控/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes remote worker browser actions to the most recent attached desktop client over machine.watch and settles via resolveResult', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-client-browser-'));
    try {
      const relay = new ClientBrowserRelay();
      const ac = new AbortController();
      const received: MachineEvent[] = [];

      relay.attachClient((ev) => {
        received.push(ev);
        if (ev.type === 'browser.request') {
          queueMicrotask(() => {
            relay.resolveResult(ev.reqId, {
              ok: true,
              mode: 'desktop-live',
              snapshot: {
                url: String(ev.action.url ?? 'https://business.x.com'),
                title: 'X Ads Manager',
                viewport: { width: 1280, height: 800 },
                scroll: { x: 0, y: 0, maxY: 0 },
                elementCount: 1,
                elementsText: '[e1] button "Create campaign"',
              },
            });
          });
        }
      }, ac.signal);

      assert.equal(relay.hasOnlineClient(), true);
      const tool = createBrowserTool({ nopearHome: dir, clientBrowser: relay });
      const res = await tool.execute('tc_live', { action: 'navigate', url: 'https://business.x.com' });
      assert.equal(res.isError, undefined);
      assert.equal(received.length, 1);
      assert.equal(received[0]?.type, 'browser.request');
      assert.equal(res.content[0]?.type, 'text');
      if (res.content[0]?.type === 'text') {
        assert.match(res.content[0].text, /\[Browser · client-pane\]/);
        assert.match(res.content[0].text, /X Ads Manager/);
        assert.match(res.content[0].text, /\[e1\] button "Create campaign"/);
      }

      // Aborting the client watch detaches immediately
      ac.abort();
      assert.equal(relay.hasOnlineClient(), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
