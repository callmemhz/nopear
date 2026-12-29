import type { DesignArtboard } from '@nopear/protocol';

export interface DesignSelectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DesignSelectionPayload {
  kind: 'element' | 'region';
  rect: DesignSelectionRect;
  selector: string;
  tagName?: string;
  textPreview?: string;
  htmlSnippet?: string;
}

export interface DesignPinAnnotation {
  id: string;
  index: number;
  artboardId: string;
  artboardTitle: string;
  selection: DesignSelectionPayload;
  comment: string;
}

export const DESIGN_CANVAS_SYSTEM_GUIDE = [
  '# NoPear Design 画布工具（`design_canvas` 已启用）',
  '当用户想探索 UI/UX 界面方案、对比多个视觉/布局变体（如方案 A / 方案 B / 手机与桌面尺寸）、设计页面或流程原型，而尚未要求直接改动正式业务代码时：',
  '- 直接调用 `design_canvas` 工具（`action: "present"` 或 `"upsert"`），在客户端右侧的无限画布上并排展示 1～4 个可真实交互的 HTML 画板（`artboards`）。',
  '- 每个画板可写完整 HTML（可使用 Tailwind Play CDN `<script src="https://cdn.tailwindcss.com"></script>`、内联 CSS 变量、真实按钮/Tab 切换交互及贴合当前仓库的设计配色），给关键区块加上清晰的语义类名或 `data-section` 属性以便用户圈选局部修改。',
  '- 用户会在右侧画布上直接体验交互，或通过「圈选修改」框选局部元素发来带编号（`#1`、`#2`）的修改意见；收到圈选意见后，调用 `design_canvas`（`action: "upsert"`）原地更新对应 `id` 的画板，直至用户拍板「采用此方案落地」再去修改工程源码。',
].join('\n');

/**
 * Recognizes `design_canvas` tool calls across all Agent runtimes (`design_canvas`, `mcp__nopear__design_canvas`,
 * `MCP Tool design_canvas`, `nopear:design_canvas`, `{ ToolName: "design_canvas" }`).
 */
export function extractDesignToolAction(
  name: string,
  input?: unknown,
): { action?: string; count?: number } | null {
  const rec = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
  const trimmed = name.trim();
  const isDirect =
    trimmed === 'design_canvas' ||
    trimmed === 'MCP Tool design_canvas' ||
    /^(?:mcp__nopear__design_canvas|nopear[:/.]design_canvas)$/i.test(trimmed);
  const isWrapped =
    rec !== null &&
    rec.ToolName === 'design_canvas' &&
    (!rec.ServerName || rec.ServerName === 'nopear');

  if (!isDirect && !isWrapped) return null;

  const args =
    rec && rec.Arguments && typeof rec.Arguments === 'object' && !Array.isArray(rec.Arguments)
      ? (rec.Arguments as Record<string, unknown>)
      : rec;
  const action = typeof args?.action === 'string' ? args.action : undefined;
  const count = Array.isArray(args?.artboards) ? args.artboards.length : undefined;
  return { action, count };
}

export function isDesignOpenTrigger(name: string, input?: unknown): boolean {
  const hit = extractDesignToolAction(name, input);
  if (!hit) return false;
  return hit.action !== 'clear' && hit.action !== 'get';
}

/**
 * Builds the sandboxed iframe `srcDoc` for a `DesignArtboard`.
 * Injects a lightweight `postMessage` bridge so `DesignPane` can toggle between `'play'` (full native interaction)
 * and `'select'` (Figma-like hover snap-to-element OR drag-lasso region selection) without needing `allow-same-origin`.
 */
export function buildDesignIframeSrcDoc(
  artboard: Pick<DesignArtboard, 'id' | 'html'>,
  initialMode: 'play' | 'select' = 'play',
): string {
  const raw = artboard.html.trim();
  const bridgeScript = `<script>
(function(){
  const ARTBOARD_ID = ${JSON.stringify(artboard.id)};
  let mode = ${JSON.stringify(initialMode)};
  let hoverBox = null, lassoBox = null, dragStart = null, isDragging = false;

  function ensureOverlay(id, css) {
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('div');
      el.id = id;
      el.style.cssText = css;
      document.documentElement.appendChild(el);
    }
    return el;
  }

  function clearOverlays() {
    if (hoverBox) hoverBox.style.display = 'none';
    if (lassoBox) lassoBox.style.display = 'none';
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return 'body';
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 4) {
      let s = cur.tagName.toLowerCase();
      if (cur.id && !cur.id.startsWith('__np_')) {
        parts.unshift(s + '#' + cur.id);
        break;
      }
      const ds = cur.getAttribute('data-section') || cur.getAttribute('data-part') || cur.getAttribute('aria-label');
      if (ds) s += '[' + JSON.stringify(ds) + ']';
      else if (typeof cur.className === 'string' && cur.className.trim()) {
        const cls = cur.className.trim().split(/\\s+/).slice(0, 2).join('.');
        if (cls) s += '.' + cls;
      }
      parts.unshift(s);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || 'body';
  }

  function describeEl(el) {
    const tag = el.tagName.toLowerCase();
    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const clone = el.cloneNode(true);
    const html = (clone.outerHTML || '').replace(/\\s+/g, ' ').trim().slice(0, 360);
    return { selector: cssPath(el), tagName: tag, textPreview: txt, htmlSnippet: html };
  }

  function pickTarget(clientX, clientY) {
    clearOverlays();
    let el = document.elementFromPoint(clientX, clientY);
    while (el && (el.id === '__np_hover__' || el.id === '__np_lasso__')) {
      el = el.parentElement;
    }
    return el && el !== document.documentElement ? el : document.body;
  }

  window.addEventListener('message', function(ev) {
    if (ev.data && ev.data.type === 'nopear-design-mode') {
      mode = ev.data.mode === 'select' ? 'select' : 'play';
      document.documentElement.style.cursor = mode === 'select' ? 'crosshair' : '';
      clearOverlays();
    }
  });

  document.addEventListener('mousemove', function(e) {
    if (mode !== 'select') return;
    if (dragStart) {
      const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
      if (!isDragging && Math.hypot(dx, dy) > 6) isDragging = true;
      if (isDragging) {
        if (hoverBox) hoverBox.style.display = 'none';
        lassoBox = ensureOverlay('__np_lasso__', 'position:fixed;z-index:2147483646;pointer-events:none;border:2px dashed #d97757;background:rgba(217,119,87,0.14);border-radius:6px;');
        const x = Math.min(dragStart.x, e.clientX), y = Math.min(dragStart.y, e.clientY);
        const w = Math.abs(dx), h = Math.abs(dy);
        lassoBox.style.display = 'block';
        lassoBox.style.left = x + 'px'; lassoBox.style.top = y + 'px';
        lassoBox.style.width = w + 'px'; lassoBox.style.height = h + 'px';
      }
      return;
    }
    const el = pickTarget(e.clientX, e.clientY);
    if (!el) return;
    const r = el.getBoundingClientRect();
    hoverBox = ensureOverlay('__np_hover__', 'position:fixed;z-index:2147483645;pointer-events:none;border:2px solid #d97757;background:rgba(217,119,87,0.08);border-radius:4px;transition:all 60ms ease-out;');
    hoverBox.style.display = 'block';
    hoverBox.style.left = r.left + 'px'; hoverBox.style.top = r.top + 'px';
    hoverBox.style.width = r.width + 'px'; hoverBox.style.height = r.height + 'px';
  }, true);

  document.addEventListener('mousedown', function(e) {
    if (mode !== 'select' || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragStart = { x: e.clientX, y: e.clientY };
    isDragging = false;
  }, true);

  document.addEventListener('mouseup', function(e) {
    if (mode !== 'select' || !dragStart) return;
    e.preventDefault();
    e.stopPropagation();
    const start = dragStart;
    const wasDrag = isDragging;
    dragStart = null;
    isDragging = false;
    clearOverlays();

    if (wasDrag) {
      const x = Math.round(Math.min(start.x, e.clientX));
      const y = Math.round(Math.min(start.y, e.clientY));
      const w = Math.max(12, Math.round(Math.abs(e.clientX - start.x)));
      const h = Math.max(12, Math.round(Math.abs(e.clientY - start.y)));
      const hits = [];
      const all = document.body ? document.body.querySelectorAll('*') : [];
      for (let i = 0; i < all.length && hits.length < 6; i++) {
        const node = all[i];
        if (node.id && node.id.startsWith('__np_')) continue;
        if (node.children.length > 3) continue;
        const nr = node.getBoundingClientRect();
        if (nr.width < 4 || nr.height < 4) continue;
        const ix = Math.max(x, nr.left), iy = Math.max(y, nr.top);
        const ax = Math.min(x + w, nr.right), ay = Math.min(y + h, nr.bottom);
        if (ax > ix && ay > iy) hits.push(describeEl(node));
      }
      window.parent.postMessage({
        type: 'nopear-design-select',
        artboardId: ARTBOARD_ID,
        selection: {
          kind: 'region',
          rect: { x, y, w, h },
          selector: hits.map(function(h){ return h.selector; }).slice(0, 3).join(', ') || '框选区域',
          textPreview: hits.map(function(h){ return h.textPreview; }).filter(Boolean).join(' / ').slice(0, 100),
          htmlSnippet: hits.map(function(h){ return h.htmlSnippet; }).filter(Boolean).slice(0, 2).join('\\n'),
        }
      }, '*');
      return;
    }

    const el = pickTarget(e.clientX, e.clientY);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const info = describeEl(el);
    window.parent.postMessage({
      type: 'nopear-design-select',
      artboardId: ARTBOARD_ID,
      selection: {
        kind: 'element',
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.max(12, Math.round(r.width)), h: Math.max(12, Math.round(r.height)) },
        selector: info.selector,
        tagName: info.tagName,
        textPreview: info.textPreview,
        htmlSnippet: info.htmlSnippet,
      }
    }, '*');
  }, true);

  document.addEventListener('click', function(e) {
    if (mode === 'select') { e.preventDefault(); e.stopPropagation(); }
  }, true);

  if (mode === 'select') document.documentElement.style.cursor = 'crosshair';
})();
</script>`;

  if (/<html[\s>]/i.test(raw)) {
    if (/<\/body>/i.test(raw)) {
      return raw.replace(/<\/body>/i, `${bridgeScript}</body>`);
    }
    return `${raw}\n${bridgeScript}`;
  }

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<script src="https://cdn.tailwindcss.com"></script>',
    '<style>html,body{margin:0;padding:0;min-height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}</style>',
    '</head>',
    '<body>',
    raw,
    bridgeScript,
    '</body>',
    '</html>',
  ].join('\n');
}

export function formatDesignAnnotationsPrompt(
  docTitle: string | undefined,
  annotations: readonly DesignPinAnnotation[],
): string {
  const header = docTitle
    ? `我在 Design 画布「${docTitle}」上圈选了以下 ${annotations.length} 处局部修改意见，请通过 \`design_canvas\`（\`action: "upsert"\`）更新对应画板：`
    : `我在 Design 画布上圈选了以下 ${annotations.length} 处局部修改意见，请通过 \`design_canvas\`（\`action: "upsert"\`）更新对应画板：`;

  const lines = annotations.map((a) => {
    const r = a.selection.rect;
    const regionDesc = `${a.selection.kind === 'region' ? '框选区域' : '点选元素'} (${r.x},${r.y} ${r.w}×${r.h})`;
    const parts = [
      `### #${a.index} 画板「${a.artboardTitle}」(id: \`${a.artboardId}\`) — ${regionDesc}`,
      `- **定位选择器**: \`${a.selection.selector}\``,
    ];
    if (a.selection.textPreview) {
      parts.push(`- **当前文案**: ${a.selection.textPreview}`);
    }
    if (a.selection.htmlSnippet) {
      parts.push(`- **命中 DOM 片段**: \`${a.selection.htmlSnippet.replace(/`/g, "'")}\``);
    }
    parts.push(`- **修改要求**: ${a.comment.trim()}`);
    return parts.join('\n');
  });

  return `${header}\n\n${lines.join('\n\n')}`;
}

export function formatDesignAdoptPrompt(artboard: Pick<DesignArtboard, 'id' | 'title' | 'width' | 'height'>): string {
  return `我已拍板选定 Design 画布中的方案「${artboard.title}」（id: \`${artboard.id}\`，${artboard.width}×${artboard.height}）。请按这个画板定稿的视觉结构与交互细节，直接落地到当前项目的正式代码中。`;
}
