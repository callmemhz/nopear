// Self-contained remote browser frontend served by the worker over NoPear's preview subdomain tunnel.
// Streams CDP Page.startScreencast frames to a <canvas> and forwards mouse/touch/keyboard/navigation events.

export function renderBrowserHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>NoPear Browser</title>
<style>
  :root {
    --bg: #111214; --bar: #1b1d21; --bar2: #24272d; --line: #2e323a;
    --ink: #eef0f4; --sub: #9aa0ad; --accent: #3b82f6; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .app { display: flex; flex-direction: column; height: 100dvh; }
  .tabs-bar { display: flex; align-items: center; gap: 4px; padding: 6px 8px 0; background: var(--bar); border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; }
  .tabs-bar::-webkit-scrollbar { display: none; }
  .tab { display: inline-flex; align-items: center; gap: 6px; max-width: 210px; min-width: 90px; height: 30px; padding: 0 8px 0 10px; border-radius: 7px 7px 0 0; background: transparent; color: var(--sub); border: 1px solid transparent; border-bottom: none; font-size: 12px; cursor: pointer; flex-shrink: 0; }
  .tab:hover { background: var(--bar2); color: var(--ink); }
  .tab.active { background: var(--bar2); color: var(--ink); border-color: var(--line); }
  .tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; text-align: left; }
  .tab-close { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 4px; border: none; background: transparent; color: var(--sub); cursor: pointer; padding: 0; }
  .tab-close:hover { background: rgba(255,255,255,.12); color: var(--ink); }
  .tab-badge { font-size: 10px; padding: 1px 4px; border-radius: 4px; background: rgba(59,130,246,.2); color: #93c5fd; flex-shrink: 0; }
  .nav-bar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: var(--bar2); border-bottom: 1px solid var(--line); }
  .icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--sub); cursor: pointer; flex-shrink: 0; }
  .icon-btn:hover { background: rgba(255,255,255,.08); color: var(--ink); }
  .icon-btn:disabled { opacity: .4; cursor: default; }
  .url-form { flex: 1; display: flex; min-width: 0; }
  .url-input { width: 100%; height: 30px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; outline: none; }
  .url-input:focus { border-color: var(--accent); }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--warn); }
  .dot.ok { background: var(--ok); }
  .dot.err { background: var(--err); }
  .stage { position: relative; flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; background: #0a0b0d; touch-action: none; }
  canvas { display: block; width: 100%; height: 100%; object-fit: contain; outline: none; cursor: default; }
  .overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(10,11,13,.75); color: var(--sub); font-size: 13px; pointer-events: none; transition: opacity .15s; }
  .overlay.hidden { opacity: 0; }
  .text-bar { display: none; gap: 6px; padding: 6px 8px; background: var(--bar); border-top: 1px solid var(--line); }
  .text-bar.open { display: flex; }
  .text-bar input { flex: 1; height: 32px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); font-size: 14px; outline: none; }
  .text-bar button { height: 32px; padding: 0 12px; border-radius: 7px; border: none; background: var(--accent); color: #fff; font-size: 13px; cursor: pointer; }
</style>
</head>
<body>
<div class="app">
  <div class="tabs-bar" id="tabsBar">
    <button class="icon-btn" id="newTabBtn" title="新建标签页" aria-label="新建标签页">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
    </button>
  </div>
  <div class="nav-bar">
    <button class="icon-btn" id="backBtn" title="后退" aria-label="后退">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
    </button>
    <button class="icon-btn" id="fwdBtn" title="前进" aria-label="前进">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
    </button>
    <button class="icon-btn" id="reloadBtn" title="刷新" aria-label="刷新">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"/></svg>
    </button>
    <form class="url-form" id="urlForm">
      <input class="url-input" id="urlInput" type="text" spellcheck="false" autocomplete="off" placeholder="输入网址，如 http://localhost:5173 或 https://..." />
    </form>
    <button class="icon-btn" id="imeBtn" title="输入文本 / 中文 / 密码" aria-label="输入文本">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 15h8"/></svg>
    </button>
    <span class="dot" id="statusDot" title="连接状态"></span>
  </div>
  <div class="stage" id="stage">
    <canvas id="screen" tabindex="0"></canvas>
    <div class="overlay" id="overlay">正在连接远程浏览器…</div>
  </div>
  <form class="text-bar" id="textBar">
    <input id="textInput" type="text" placeholder="输入文本（支持中文 / 粘贴）后回车发送到远程页面焦点处…" />
    <button type="submit">发送</button>
  </form>
</div>
<script>
(() => {
  const qs = new URLSearchParams(location.search);
  const canvas = document.getElementById('screen');
  const ctx = canvas.getContext('2d');
  const stage = document.getElementById('stage');
  const overlay = document.getElementById('overlay');
  const tabsBar = document.getElementById('tabsBar');
  const newTabBtn = document.getElementById('newTabBtn');
  const urlForm = document.getElementById('urlForm');
  const urlInput = document.getElementById('urlInput');
  const statusDot = document.getElementById('statusDot');
  const textBar = document.getElementById('textBar');
  const textInput = document.getElementById('textInput');

  let targets = [];
  let activePort = qs.get('port') ? Number(qs.get('port')) : null;
  let activeTargetId = qs.get('target') || null;
  let ws = null;
  let frameW = 1280, frameH = 800;
  let lastMoveAt = 0;

  function setStatus(state, text) {
    statusDot.className = 'dot ' + (state === 'ok' ? 'ok' : state === 'err' ? 'err' : '');
    if (text) { overlay.textContent = text; overlay.classList.remove('hidden'); }
    else { overlay.classList.add('hidden'); }
  }

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function renderTabs() {
    for (const el of [...tabsBar.querySelectorAll('.tab')]) el.remove();
    for (const t of targets) {
      const btn = document.createElement('div');
      btn.className = 'tab' + (t.cdpPort === activePort && t.targetId === activeTargetId ? ' active' : '');
      btn.title = (t.title || t.url || 'New Tab') + ' (:' + t.cdpPort + ')';
      btn.onclick = () => selectTarget(t.cdpPort, t.targetId);
      if (!t.managed) {
        const b = document.createElement('span');
        b.className = 'tab-badge';
        b.textContent = ':' + t.cdpPort;
        btn.appendChild(b);
      }
      const span = document.createElement('span');
      span.className = 'tab-title';
      span.textContent = t.title || t.url || 'New Tab';
      btn.appendChild(span);
      const close = document.createElement('button');
      close.className = 'tab-close';
      close.type = 'button';
      close.innerHTML = '&#215;';
      close.onclick = async (e) => {
        e.stopPropagation();
        await fetch('/api/tabs/' + t.cdpPort + '/' + encodeURIComponent(t.targetId), { method: 'DELETE' });
        if (t.cdpPort === activePort && t.targetId === activeTargetId) { activeTargetId = null; }
        await loadTargets(true);
      };
      btn.appendChild(close);
      tabsBar.insertBefore(btn, newTabBtn);
    }
  }

  async function loadTargets(autoSelect) {
    try {
      const res = await fetch('/api/targets');
      const data = await res.json();
      targets = data.targets || [];
      if (autoSelect && targets.length > 0) {
        const match = targets.find((t) => (!activePort || t.cdpPort === activePort) && (!activeTargetId || t.targetId === activeTargetId));
        const pick = match || targets[0];
        if (!ws || pick.cdpPort !== activePort || pick.targetId !== activeTargetId) {
          selectTarget(pick.cdpPort, pick.targetId);
        }
      }
      renderTabs();
    } catch { /* retry on next poll */ }
  }

  function currentViewport() {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(360, Math.min(1920, Math.round(rect.width || 1280)));
    const h = Math.max(320, Math.min(1200, Math.round(rect.height || 800)));
    return { width: w, height: h };
  }

  function selectTarget(port, targetId) {
    activePort = port;
    activeTargetId = targetId;
    renderTabs();
    if (ws) { try { ws.close(); } catch {} ws = null; }
    setStatus('connecting', '正在连接标签页…');
    const vp = currentViewport();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = proto + '//' + location.host + '/ws?port=' + port + '&target=' + encodeURIComponent(targetId) + '&w=' + vp.width + '&h=' + vp.height;
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      setStatus('ok', '');
      const navUrl = qs.get('url');
      if (navUrl) { qs.delete('url'); send({ type: 'navigate', url: navUrl }); }
    };
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'frame') {
        const img = new Image();
        img.onload = () => {
          frameW = msg.width || img.naturalWidth || frameW;
          frameH = msg.height || img.naturalHeight || frameH;
          if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
          }
          ctx.drawImage(img, 0, 0);
          overlay.classList.add('hidden');
        };
        img.src = 'data:image/jpeg;base64,' + msg.data;
      } else if (msg.type === 'meta') {
        if (document.activeElement !== urlInput && msg.url) urlInput.value = msg.url;
        if (msg.title) document.title = msg.title + ' · NoPear Browser';
        const cur = targets.find((t) => t.cdpPort === activePort && t.targetId === activeTargetId);
        if (cur) { if (msg.title) cur.title = msg.title; if (msg.url) cur.url = msg.url; renderTabs(); }
      } else if (msg.type === 'error') {
        setStatus('err', msg.message || '连接失败');
      }
    };
    sock.onclose = () => {
      if (ws === sock) setStatus('err', '连接已断开，请刷新或切换标签页');
    };
  }

  function mapPoint(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const cw = canvas.width || frameW;
    const ch = canvas.height || frameH;
    const scale = Math.min(rect.width / cw, rect.height / ch);
    const drawW = cw * scale;
    const drawH = ch * scale;
    const offX = rect.left + (rect.width - drawW) / 2;
    const offY = rect.top + (rect.height - drawH) / 2;
    const x = Math.max(0, Math.min(frameW, Math.round(((clientX - offX) / drawW) * frameW)));
    const y = Math.max(0, Math.min(frameH, Math.round(((clientY - offY) / drawH) * frameH)));
    return { x, y };
  }

  function modsOf(e) {
    return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  }
  const btnName = (b) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');

  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    const { x, y } = mapPoint(e.clientX, e.clientY);
    send({ type: 'mouse', action: 'mousePressed', x, y, button: btnName(e.button), clickCount: e.detail || 1, modifiers: modsOf(e) });
  });
  canvas.addEventListener('mouseup', (e) => {
    const { x, y } = mapPoint(e.clientX, e.clientY);
    send({ type: 'mouse', action: 'mouseReleased', x, y, button: btnName(e.button), clickCount: e.detail || 1, modifiers: modsOf(e) });
  });
  canvas.addEventListener('mousemove', (e) => {
    const now = performance.now();
    if (now - lastMoveAt < 30) return;
    lastMoveAt = now;
    const { x, y } = mapPoint(e.clientX, e.clientY);
    send({ type: 'mouse', action: 'mouseMoved', x, y, button: 'none', modifiers: modsOf(e) });
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x, y } = mapPoint(e.clientX, e.clientY);
    send({ type: 'wheel', x, y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY), modifiers: modsOf(e) });
  }, { passive: false });

  // Touch support for mobile: tap -> click, drag -> scroll.
  let touchStart = null;
  let touchMoved = false;
  canvas.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStart = { x: t.clientX, y: t.clientY, lastY: t.clientY };
    touchMoved = false;
  }, { passive: true });
  canvas.addEventListener('touchmove', (e) => {
    if (!touchStart || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dy = touchStart.lastY - t.clientY;
    if (Math.abs(t.clientY - touchStart.y) > 8 || Math.abs(t.clientX - touchStart.x) > 8) touchMoved = true;
    if (touchMoved) {
      e.preventDefault();
      touchStart.lastY = t.clientY;
      const { x, y } = mapPoint(t.clientX, t.clientY);
      send({ type: 'wheel', x, y, deltaX: 0, deltaY: Math.round(dy * 2) });
    }
  }, { passive: false });
  canvas.addEventListener('touchend', () => {
    if (touchStart && !touchMoved) {
      const { x, y } = mapPoint(touchStart.x, touchStart.y);
      send({ type: 'mouse', action: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      send({ type: 'mouse', action: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
    touchStart = null;
  });

  canvas.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return; // let paste event handle it
    e.preventDefault();
    send({ type: 'key', action: 'keyDown', key: e.key, code: e.code, keyCode: e.keyCode, text: e.key.length === 1 ? e.key : '', modifiers: modsOf(e) });
  });
  canvas.addEventListener('keyup', (e) => {
    e.preventDefault();
    send({ type: 'key', action: 'keyUp', key: e.key, code: e.code, keyCode: e.keyCode, modifiers: modsOf(e) });
  });
  window.addEventListener('paste', (e) => {
    if (document.activeElement === urlInput || document.activeElement === textInput) return;
    const txt = e.clipboardData && e.clipboardData.getData('text');
    if (txt) { e.preventDefault(); send({ type: 'text', text: txt }); }
  });

  document.getElementById('backBtn').onclick = () => send({ type: 'back' });
  document.getElementById('fwdBtn').onclick = () => send({ type: 'forward' });
  document.getElementById('reloadBtn').onclick = () => send({ type: 'reload' });
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== 'nopear-nav') return;
    if (d.action === 'back' || d.action === 'forward' || d.action === 'reload') send({ type: d.action });
  });
  document.getElementById('imeBtn').onclick = () => {
    textBar.classList.toggle('open');
    if (textBar.classList.contains('open')) textInput.focus();
  };
  textBar.addEventListener('submit', (e) => {
    e.preventDefault();
    if (textInput.value) { send({ type: 'text', text: textInput.value }); textInput.value = ''; }
  });
  urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    let v = urlInput.value.trim();
    if (!v) return;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) v = 'http://' + v;
    send({ type: 'navigate', url: v });
    canvas.focus();
  });
  newTabBtn.onclick = async () => {
    const res = await fetch('/api/tabs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: activePort }) });
    const data = await res.json();
    if (data.cdpPort && data.targetId) {
      activePort = data.cdpPort;
      activeTargetId = data.targetId;
      await loadTargets(false);
      selectTarget(data.cdpPort, data.targetId);
    }
  };

  let resizeTimer = null;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const vp = currentViewport();
      send({ type: 'viewport', width: vp.width, height: vp.height });
    }, 200);
  }).observe(stage);

  void loadTargets(true);
  setInterval(() => void loadTargets(false), 5000);
})();
</script>
</body>
</html>`;
}
