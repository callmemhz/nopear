import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ChromeBrowserActor,
  isScriptableWebUrl,
  normalizeNavigateUrl,
  type ChromeActorApis,
  type ChromeTabInfo,
} from './browser-actor';

function createMockChromeApis(initialTabs: ChromeTabInfo[] = []) {
  let nextTabId = 100;
  let nextGroupId = 500;
  const tabs: ChromeTabInfo[] = initialTabs.map((t) => ({
    status: 'complete',
    windowId: 1,
    ...t,
  }));
  const groupMeta = new Map<number, { title?: string; color?: string }>();
  const scriptCalls: Array<{ tabId: number; fnName: string; args?: unknown[] }> = [];
  let consoleStore: Array<{ level: 'log' | 'info' | 'warn' | 'error'; message: string; ts: string }> = [
    { level: 'error', message: 'ReferenceError: foo is not defined', ts: '2026-12-20T08:00:00Z' },
  ];

  const activateOnly = (id: number) => {
    for (const t of tabs) {
      t.active = t.id === id;
    }
  };

  const api: ChromeActorApis = {
    settleDelayMs: 0,
    tabs: {
      async query(q) {
        return tabs.filter((t) => {
          if (q.active !== undefined && Boolean(t.active) !== q.active) return false;
          return true;
        });
      },
      async get(tabId) {
        const hit = tabs.find((t) => t.id === tabId);
        if (!hit) throw new Error(`No tab with id: ${tabId}`);
        return { ...hit };
      },
      async create(props) {
        const created: ChromeTabInfo = {
          id: ++nextTabId,
          windowId: props.windowId ?? 1,
          url: props.url,
          title: `Page ${props.url}`,
          active: props.active !== false,
          status: 'complete',
        };
        if (created.active) activateOnly(created.id!);
        tabs.push(created);
        return { ...created };
      },
      async update(tabId, props) {
        const hit = tabs.find((t) => t.id === tabId);
        if (!hit) throw new Error(`No tab with id: ${tabId}`);
        if (props.url !== undefined) {
          hit.url = props.url;
          hit.title = `Loaded ${props.url}`;
        }
        if (props.active) activateOnly(tabId);
        return { ...hit };
      },
      async reload(tabId) {
        const hit = tabs.find((t) => t.id === tabId);
        if (!hit) throw new Error(`No tab with id: ${tabId}`);
      },
      async remove(tabId) {
        const idx = tabs.findIndex((t) => t.id === tabId);
        if (idx >= 0) tabs.splice(idx, 1);
      },
      async goBack() {},
      async goForward() {},
      async group(opts) {
        const gid = opts.groupId ?? ++nextGroupId;
        const ids = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
        for (const id of ids) {
          const hit = tabs.find((t) => t.id === id);
          if (hit) hit.groupId = gid;
        }
        return gid;
      },
      async captureVisibleTab() {
        return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      },
    },
    tabGroups: {
      async update(gid, props) {
        groupMeta.set(gid, { title: props.title, color: props.color });
      },
    },
    scripting: {
      async executeScript(inj) {
        const fnName = inj.func.name;
        scriptCalls.push({ tabId: inj.target.tabId, fnName, args: inj.args as unknown[] | undefined });
        const tab = tabs.find((t) => t.id === inj.target.tabId);
        if (fnName === 'inPageInstallHooksAndSnapshot') {
          return [
            {
              result: {
                url: tab?.url ?? '',
                title: tab?.title ?? '',
                viewport: { width: 1280, height: 800 },
                scroll: { x: 0, y: 0, maxY: 600 },
                elementCount: 2,
                elementsText: '[e1] button "登录"\n[e2] input[text] placeholder="搜索"',
                textExcerpt: '欢迎来到测试站点',
                consoleErrors: consoleStore.filter((c) => c.level === 'error'),
              } as never,
            },
          ];
        }
        if (fnName === 'inPageClick') {
          const arg = (inj.args?.[0] ?? {}) as { ref?: string };
          return [{ result: (arg.ref === 'missing' ? { ok: false } : { ok: true, tag: 'BUTTON' }) as never }];
        }
        if (fnName === 'inPageFillOrType') {
          const arg = (inj.args?.[0] ?? {}) as { ref?: string };
          return [{ result: (arg.ref === 'missing' ? { ok: false } : { ok: true }) as never }];
        }
        if (fnName === 'inPageEvaluate') {
          return [{ result: { answer: 42 } as never }];
        }
        if (fnName === 'inPageReadConsole') {
          const clear = Boolean(inj.args?.[0]);
          const out = [...consoleStore];
          if (clear) consoleStore = [];
          return [{ result: out as never }];
        }
        return [{ result: true as never }];
      },
    },
  };

  return { api, tabs, groupMeta, scriptCalls };
}

describe('ChromeBrowserActor (MV3 Real-Tab Automation)', () => {
  it('classifies scriptable vs restricted Chrome URLs and normalizes bare domains/localhost', () => {
    assert.equal(isScriptableWebUrl('https://github.com/nopear'), true);
    assert.equal(isScriptableWebUrl('http://localhost:5173/app'), true);
    assert.equal(isScriptableWebUrl('chrome://extensions'), false);
    assert.equal(isScriptableWebUrl('chrome-extension://abcd/web/index.html'), false);
    assert.equal(isScriptableWebUrl('https://chromewebstore.google.com/detail/foo'), false);

    assert.equal(normalizeNavigateUrl('localhost:3000/api'), 'http://localhost:3000/api');
    assert.equal(normalizeNavigateUrl('example.com/docs'), 'https://example.com/docs');
  });

  it('snapshots, clicks, fills, evaluates, reads console, and screenshots the active real Chrome tab', async () => {
    const { api, scriptCalls } = createMockChromeApis([
      { id: 10, url: 'https://app.example.com/dashboard', title: 'Dashboard', active: true },
      { id: 11, url: 'chrome-extension://self/web/index.html', title: 'NoPear Workspace', active: false },
    ]);
    const actor = new ChromeBrowserActor(api);

    // 1) tabs excludes extension's own pages
    const tabsRes = await actor.act({ action: 'tabs' });
    assert.equal(tabsRes.ok, true);
    assert.equal((tabsRes.tabs as unknown[]).length, 1);

    // 2) snapshot reads interactive elements + console errors
    const snapRes = await actor.act({ action: 'snapshot' });
    assert.equal(snapRes.ok, true);
    assert.equal((snapRes.snapshot as { elementCount: number }).elementCount, 2);

    // 3) click & fill by ref
    const clickRes = await actor.act({ action: 'click', ref: 'e1' });
    assert.equal(clickRes.ok, true);

    const missingClick = await actor.act({ action: 'click', ref: 'missing' });
    assert.equal(missingClick.ok, false);
    assert.match(String(missingClick.error), /Element not found/);

    const fillRes = await actor.act({ action: 'fill', ref: 'e2', text: 'hello world', submit: true });
    assert.equal(fillRes.ok, true);

    // 4) evaluate & console (with clearConsole)
    const evalRes = await actor.act({ action: 'evaluate', script: '({ answer: 42 })' });
    assert.equal(evalRes.ok, true);
    assert.deepEqual(evalRes.result, { answer: 42 });

    const consoleRes = await actor.act({ action: 'console', clearConsole: true });
    assert.equal(consoleRes.ok, true);
    assert.equal((consoleRes.logs as unknown[]).length, 1);
    const consoleAfterClear = await actor.act({ action: 'console' });
    assert.equal((consoleAfterClear.logs as unknown[]).length, 0);

    // 5) screenshot strips data URL prefix
    const shotRes = await actor.act({ action: 'screenshot' });
    assert.equal(shotRes.ok, true);
    assert.equal(typeof shotRes.pngBase64, 'string');
    assert.equal(String(shotRes.pngBase64).startsWith('data:'), false);

    // 6) close refuses to kill a user's pre-existing tab
    const closeUserTab = await actor.act({ action: 'close' });
    assert.equal(closeUserTab.ok, true);
    assert.equal((closeUserTab.result as { closed: boolean }).closed, false);
    assert.ok(scriptCalls.length >= 6);
  });

  it('isolates per-session caller tabs, groups new Agent tabs into 🎯 NoPear, and allows closing Agent-opened tabs', async () => {
    const { api, tabs, groupMeta } = createMockChromeApis([
      { id: 10, url: 'https://news.ycombinator.com', title: 'HN', active: true },
    ]);
    const actor = new ChromeBrowserActor(api);

    const callerA = { workerId: 'w_dev', sessionId: 'sess_a' };
    const callerB = { workerId: 'w_dev', sessionId: 'sess_b' };

    const navA = await actor.act({
      action: 'navigate',
      url: 'localhost:5173',
      newTab: true,
      _caller: callerA,
    });
    assert.equal(navA.ok, true);
    assert.equal((navA.snapshot as { url: string }).url, 'http://localhost:5173');

    const navB = await actor.act({
      action: 'navigate',
      url: 'https://docs.example.com',
      newTab: true,
      _caller: callerB,
    });
    assert.equal(navB.ok, true);
    assert.equal(tabs.length, 3);

    // Both Agent-created tabs are placed into the `🎯 NoPear` tab group
    const groups = [...groupMeta.values()];
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.title, '🎯 NoPear');

    // Subsequent snapshot from callerA stays pinned to callerA's tab (`http://localhost:5173`), not callerB's active tab!
    const snapA = await actor.act({ action: 'snapshot', _caller: callerA });
    assert.equal(snapA.ok, true);
    assert.equal((snapA.snapshot as { url: string }).url, 'http://localhost:5173');

    // Closing callerA's Agent-created tab removes it cleanly
    const closeA = await actor.act({ action: 'close', _caller: callerA });
    assert.equal(closeA.ok, true);
    assert.equal((closeA.result as { closed: boolean }).closed, true);
    assert.equal(tabs.length, 2);
  });

  it('skips chrome:// internal tabs when picking a scriptable tab for snapshot', async () => {
    const { api } = createMockChromeApis([
      { id: 20, url: 'chrome://extensions', title: 'Extensions', active: true },
      { id: 21, url: 'https://nopear.dev/board', title: 'NoPear Board', active: false },
    ]);
    const actor = new ChromeBrowserActor(api);

    const snap = await actor.act({ action: 'snapshot' });
    assert.equal(snap.ok, true);
    assert.equal((snap.snapshot as { url: string }).url, 'https://nopear.dev/board');
  });
});
