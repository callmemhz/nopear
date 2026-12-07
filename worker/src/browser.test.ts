import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { BrowserManager, findChromiumBinary } from './browser';

describe('BrowserManager (built-in Chromium + CDP + screencast UI)', () => {
  const bin = findChromiumBinary();

  it('launches persistent Chromium, serves screencast UI, and supports agent browser-use actions', { skip: !bin }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'nopear-browser-test-'));
    const demoServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Login Demo</title></head><body>
        <input id="user" type="text" placeholder="Username" />
        <button id="go" onclick="document.getElementById('out').textContent='Hi ' + document.getElementById('user').value">Sign In</button>
        <div id="out"></div>
      </body></html>`);
    });
    await new Promise<void>((r) => demoServer.listen(0, '127.0.0.1', () => r()));
    const demoPort = (demoServer.address() as { port: number }).port;

    const mgr = new BrowserManager({ home, idleMs: 0 });
    after(async () => {
      mgr.close();
      demoServer.close();
      await new Promise((r) => setTimeout(r, 150));
      try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });

    const st = await mgr.ensure();
    assert.equal(st.running, true);
    assert.ok(st.cdpPort && st.cdpPort > 0);
    assert.ok(st.uiPort && st.uiPort > 0);
    assert.ok(st.targets.length >= 1);

    // 1) Screencast UI server serves HTML and /api/targets.
    const uiRes = await fetch(`http://127.0.0.1:${st.uiPort}/`);
    assert.equal(uiRes.status, 200);
    assert.match(await uiRes.text(), /NoPear Browser/);
    const targetsRes = await fetch(`http://127.0.0.1:${st.uiPort}/api/targets`);
    assert.equal(targetsRes.status, 200);
    const targetsJson = (await targetsRes.json()) as { targets: { cdpPort: number }[] };
    assert.ok(targetsJson.targets.some((t) => t.cdpPort === st.cdpPort));

    // 2) Agent navigates, types into input, clicks button, reads snapshot, and takes screenshot.
    await mgr.runAction({ action: 'navigate', url: `http://127.0.0.1:${demoPort}/` });
    await mgr.runAction({ action: 'type', selector: '#user', text: 'zhaohe' });
    await mgr.runAction({ action: 'click', selector: '#go' });
    const snap = await mgr.runAction({ action: 'snapshot' });
    const parsed = JSON.parse(snap.text) as { title: string; text: string };
    assert.equal(parsed.title, 'Login Demo');
    assert.match(parsed.text, /Hi zhaohe/);

    const shot = await mgr.runAction({ action: 'screenshot' });
    assert.ok(shot.screenshotBase64 && shot.screenshotBase64.length > 500);
  });
});
