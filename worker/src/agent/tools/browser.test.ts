import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LocalMcpBridge } from '../acp/mcp-bridge';
import { createBrowserTool, disposeSharedHeadlessBrowser, findChromiumBinary } from './browser';

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('createBrowserTool & multi-agent LocalMcpBridge integration', () => {
  it('routes actions to DesktopBrowserBridge when desktop-browser.json is active and exposes image/text over MCP for CLI agents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-browser-test-'));
    const calls: Array<{ action: string; body: Record<string, unknown> }> = [];
    const expectedToken = 'secret-desktop-token';

    const desktopServer = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'desktop-live', tabs: 1 }));
        return;
      }
      if (req.url === '/act' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          const action = String(body.action ?? '');
          calls.push({ action, body });
          res.writeHead(200, { 'content-type': 'application/json' });
          if (action === 'screenshot') {
            res.end(
              JSON.stringify({
                ok: true,
                mode: 'desktop-live',
                pngBase64: TINY_PNG_BASE64,
                width: 1280,
                height: 800,
                url: 'http://localhost:5173/',
                title: 'Demo App',
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              ok: true,
              mode: 'desktop-live',
              snapshot: {
                url: String(body.url ?? 'http://localhost:5173/'),
                title: 'Demo App',
                viewport: { width: 1280, height: 800 },
                scroll: { x: 0, y: 0, maxY: 0 },
                elementCount: 2,
                elementsText: '[e1] button "Submit"\n[e2] input "Email"',
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => desktopServer.listen(0, '127.0.0.1', () => r()));
    const port = (desktopServer.address() as { port: number }).port;
    writeFileSync(
      join(dir, 'desktop-browser.json'),
      JSON.stringify({ port, token: expectedToken, pid: process.pid }),
      'utf8',
    );

    const browserTool = createBrowserTool({ nopearHome: dir });
    const mcpBridge = new LocalMcpBridge(undefined, [browserTool]);
    await mcpBridge.start();

    try {
      // 1. Direct execution (NoPear API native agent & subagents)
      const navRes = await browserTool.execute('tc_1', { action: 'navigate', url: 'http://localhost:5173' });
      assert.equal(navRes.isError, undefined);
      assert.equal(navRes.content[0]?.type, 'text');
      if (navRes.content[0]?.type === 'text') {
        assert.match(navRes.content[0].text, /\[Browser · desktop-live\]/);
        assert.match(navRes.content[0].text, /\[e1\] button "Submit"/);
      }

      const shotRes = await browserTool.execute('tc_2', { action: 'screenshot' });
      assert.equal(shotRes.content.length, 2);
      assert.equal(shotRes.content[1]?.type, 'image');
      if (shotRes.content[1]?.type === 'image') {
        assert.equal(shotRes.content[1].mimeType, 'image/png');
        assert.equal(shotRes.content[1].data, TINY_PNG_BASE64);
      }

      // 2. Loopback MCP execution (Claude Code / Codex / Antigravity / Grok ACP CLI sessions)
      const spec = mcpBridge.specForSession('acp_sess_1');
      const authHeader = spec.headers?.[0]?.value ?? '';

      const listRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.ok(listJson.result.tools.some((t) => t.name === 'browser'));

      const mcpShotRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser', arguments: { action: 'screenshot' } },
        }),
      });
      const mcpShotJson = (await mcpShotRes.json()) as {
        result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
      };
      assert.equal(mcpShotJson.result.content[0]?.type, 'text');
      assert.equal(mcpShotJson.result.content[1]?.type, 'image');
      assert.equal(mcpShotJson.result.content[1]?.mimeType, 'image/png');
      assert.equal(mcpShotJson.result.content[1]?.data, TINY_PNG_BASE64);

      assert.equal(calls.length, 3);
      assert.equal(calls[0]!.action, 'navigate');
    } finally {
      await mcpBridge.close();
      await new Promise<void>((r) => desktopServer.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to headless Chromium CDP when NoPear desktop app is not open', async (t) => {
    if (!findChromiumBinary()) {
      t.skip('No local Chrome/Chromium binary installed');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'nopear-headless-cdp-'));
    const htmlServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>NoPear CDP Test</title></head>
  <body>
    <h1 id="heading">Ready</h1>
    <input id="nameInput" placeholder="Your name" />
    <button id="goBtn" onclick="
      const v = document.getElementById('nameInput').value;
      document.getElementById('heading').textContent = 'Hello, ' + v + '!';
      console.log('greeted:' + v);
    ">Greet</button>
  </body>
</html>`);
    });

    await new Promise<void>((r) => htmlServer.listen(0, '127.0.0.1', () => r()));
    const port = (htmlServer.address() as { port: number }).port;
    const browserTool = createBrowserTool({ nopearHome: dir });

    try {
      const nav = await browserTool.execute('cdp_1', {
        action: 'navigate',
        url: `http://127.0.0.1:${port}/`,
      });
      assert.equal(nav.isError, undefined);
      const navText = nav.content[0]?.type === 'text' ? nav.content[0].text : '';
      assert.match(navText, /NoPear CDP Test/);
      assert.match(navText, /\[e1\] input/);
      assert.match(navText, /\[e2\] button "Greet"/);

      const filled = await browserTool.execute('cdp_2', {
        action: 'fill',
        ref: 'e1',
        text: 'NoPear',
      });
      assert.equal(filled.isError, undefined);

      const clicked = await browserTool.execute('cdp_3', {
        action: 'click',
        ref: 'e2',
      });
      assert.equal(clicked.isError, undefined);
      const clickText = clicked.content[0]?.type === 'text' ? clicked.content[0].text : '';
      assert.match(clickText, /Hello, NoPear!/);

      const logs = await browserTool.execute('cdp_4', { action: 'console' });
      const logText = logs.content[0]?.type === 'text' ? logs.content[0].text : '';
      assert.match(logText, /greeted:NoPear/);

      const shot = await browserTool.execute('cdp_5', { action: 'screenshot' });
      assert.equal(shot.isError, undefined);
      assert.equal(shot.content[1]?.type, 'image');
      if (shot.content[1]?.type === 'image') {
        assert.equal(shot.content[1].mimeType, 'image/png');
        assert.ok(shot.content[1].data.length > 100);
      }

      await browserTool.execute('cdp_6', { action: 'close' });
    } finally {
      await disposeSharedHeadlessBrowser();
      await new Promise<void>((r) => htmlServer.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
