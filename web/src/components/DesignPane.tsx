import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildDesignIframeSrcDoc,
  formatDesignAdoptPrompt,
  formatDesignAnnotationsPrompt,
  sanitizeLinkName,
  type DesignPinAnnotation,
  type DesignSelectionPayload,
} from '@nopear/core';
import { sessionKey, type DesignArtboard, type SessionDesignDoc } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { reportError } from '../routes/root';
import { useOpenLinkedSession } from './LinkedSessionCard';
import { Icon } from './Icons';

export const DESIGN_UPDATED_EVENT = 'nopear:design-updated';
export const OPEN_DESIGN_CANVAS_EVENT = 'nopear:open-design-canvas';

export function emitDesignCanvasUpdated(workerId: string, sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ workerId: string; sessionId: string }>(DESIGN_UPDATED_EVENT, {
      detail: { workerId, sessionId },
    }),
  );
}

export function requestOpenDesignCanvas(workerId: string, sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ workerId: string; sessionId: string }>(OPEN_DESIGN_CANVAS_EVENT, {
      detail: { workerId, sessionId },
    }),
  );
}

interface DraftPinState {
  artboardId: string;
  artboardTitle: string;
  selection: DesignSelectionPayload;
  comment: string;
}

const ARTBOARD_GAP = 56;
const STAGE_PADDING = 64;

/**
 * Pure Native Design Canvas (`DesignPane`):
 * - Infinite pan & zoom multi-artboard HTML stage (side-by-side variants / mobile + desktop viewports).
 * - Two clean modes:
 *   1. `交互体验` (`play`): click, scroll, and test interactive prototypes live.
 *   2. `圈选修改` (`select`): hover-click any element or drag a lasso box to pin `#1`, `#2` local modification notes
 *      across artboards, then send all circled feedback to the Agent in one batch.
 * - 1-click Adopt (`✓ 拍板落地`) or Spawn Linked Child Card (`⑂ 开子卡落地`) on any artboard.
 */
export function DesignPane({
  workerId,
  sessionId,
  onFocusPane,
}: {
  workerId: string;
  sessionId: string;
  onFocusPane?: () => void;
}) {
  const key = sessionKey(workerId, sessionId);
  const session = useEngine((s) => s.timelines[key]?.session ?? s.sessions[workerId]?.[sessionId]);
  const openLinked = useOpenLinkedSession();

  const [doc, setDoc] = useState<SessionDesignDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<'play' | 'select'>('play');
  const modeRef = useRef<'play' | 'select'>('play');
  modeRef.current = mode;

  const [zoom, setZoom] = useState(0.75);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 40, y: 36 });
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const hasAutoFittedRef = useRef<string>('');

  const [pins, setPins] = useState<DesignPinAnnotation[]>([]);
  const [draftPin, setDraftPin] = useState<DraftPinState | null>(null);
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [spawningId, setSpawningId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRefs = useRef<Record<string, HTMLIFrameElement | null>>({});

  const loadDoc = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await engine.rpc(workerId, 'designs.get', { sessionId });
      setDoc(res.doc);
    } catch (err) {
      if (!silent) reportError(err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [workerId, sessionId]);

  useEffect(() => {
    hasAutoFittedRef.current = '';
    setPins([]);
    setDraftPin(null);
    void loadDoc(false);
  }, [loadDoc]);

  useEffect(() => {
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ workerId?: string; sessionId?: string }>).detail;
      if (detail?.workerId === workerId && detail?.sessionId === sessionId) {
        void loadDoc(true);
      }
    };
    window.addEventListener(DESIGN_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(DESIGN_UPDATED_EVENT, onUpdated);
  }, [workerId, sessionId, loadDoc]);

  // Sync mode into all mounted artboard iframes without reloading their DOM state
  const broadcastMode = useCallback((nextMode: 'play' | 'select') => {
    for (const frame of Object.values(iframeRefs.current)) {
      try {
        frame?.contentWindow?.postMessage({ type: 'nopear-design-mode', mode: nextMode }, '*');
      } catch {
        // Ignore cross-origin sandbox edge cases
      }
    }
  }, []);

  useEffect(() => {
    broadcastMode(mode);
    if (mode === 'play') setDraftPin(null);
  }, [mode, broadcastMode]);

  // Listen for `nopear-design-select` messages from any artboard iframe
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as {
        type?: string;
        artboardId?: string;
        selection?: DesignSelectionPayload;
      } | null;
      if (!data || data.type !== 'nopear-design-select' || typeof data.artboardId !== 'string' || !data.selection) {
        return;
      }
      const board = doc?.artboards.find((a) => a.id === data.artboardId);
      if (!board) return;
      // Verify the message came from one of THIS DesignPane's iframes when multiple panes exist
      const frame = iframeRefs.current[board.id];
      if (frame?.contentWindow && ev.source && ev.source !== frame.contentWindow) {
        return;
      }
      onFocusPane?.();
      setEditingPinId(null);
      setDraftPin({
        artboardId: board.id,
        artboardTitle: board.title,
        selection: data.selection,
        comment: '',
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [doc?.artboards, onFocusPane]);

  // Spacebar hold-to-pan
  useEffect(() => {
    const isInput = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isInput(e.target)) {
        setSpaceHeld(true);
      } else if (e.key === 'Escape') {
        setDraftPin(null);
        setEditingPinId(null);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  const artboards = doc?.artboards ?? [];

  const fitToStage = useCallback((boards: DesignArtboard[]) => {
    const el = stageRef.current;
    if (!el || boards.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) return;
    const totalW =
      boards.reduce((sum, b) => sum + (b.width || 1200), 0) + Math.max(0, boards.length - 1) * ARTBOARD_GAP;
    const maxH = Math.max(...boards.map((b) => b.height || 800)) + 56;
    const availW = Math.max(200, rect.width - STAGE_PADDING * 2);
    const availH = Math.max(200, rect.height - STAGE_PADDING * 2);
    const fitZ = Math.max(0.22, Math.min(1, Math.min(availW / totalW, availH / maxH)));
    const nextX = Math.max(28, Math.round((rect.width - totalW * fitZ) / 2));
    const nextY = Math.max(28, Math.round((rect.height - maxH * fitZ) / 2));
    setZoom(Number(fitZ.toFixed(2)));
    setPan({ x: nextX, y: nextY });
  }, []);

  useEffect(() => {
    if (artboards.length === 0) return;
    const sig = artboards.map((a) => `${a.id}:${a.width}x${a.height}`).join('|');
    if (hasAutoFittedRef.current !== sig) {
      hasAutoFittedRef.current = sig;
      requestAnimationFrame(() => fitToStage(artboards));
    }
  }, [artboards, fitToStage]);

  // Memoize srcDoc per artboard content so mode toggles never reload the iframe
  const srcDocMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const b of artboards) {
      map[b.id] = buildDesignIframeSrcDoc(b, modeRef.current);
    }
    return map;
  }, [artboards]);

  const adjustZoom = (delta: number) => {
    setZoom((z) => Math.max(0.2, Math.min(2, Number((z + delta).toFixed(2)))));
  };

  const commitDraftPin = useCallback((): DesignPinAnnotation[] | null => {
    if (!draftPin || !draftPin.comment.trim()) return null;
    const nextPin: DesignPinAnnotation = {
      id: `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      index: pins.length + 1,
      artboardId: draftPin.artboardId,
      artboardTitle: draftPin.artboardTitle,
      selection: draftPin.selection,
      comment: draftPin.comment.trim(),
    };
    const nextList = [...pins, nextPin];
    setPins(nextList);
    setDraftPin(null);
    return nextList;
  }, [draftPin, pins]);

  const removePin = (id: string) => {
    setPins((prev) =>
      prev
        .filter((p) => p.id !== id)
        .map((p, idx) => ({ ...p, index: idx + 1 })),
    );
    if (editingPinId === id) setEditingPinId(null);
  };

  const sendAnnotations = async (listToSend?: DesignPinAnnotation[]) => {
    const list = listToSend ?? pins;
    if (list.length === 0 || sending) return;
    setSending(true);
    try {
      const prompt = formatDesignAnnotationsPrompt(doc?.title, list);
      await engine.send(workerId, sessionId, prompt);
      setPins([]);
      setDraftPin(null);
      setEditingPinId(null);
      setMode('play');
    } catch (err) {
      reportError(err);
    } finally {
      setSending(false);
    }
  };

  const handleAdoptInPlace = async (board: DesignArtboard) => {
    try {
      await engine.send(workerId, sessionId, formatDesignAdoptPrompt(board));
    } catch (err) {
      reportError(err);
    }
  };

  const handleSpawnChildToImplement = async (board: DesignArtboard) => {
    if (spawningId) return;
    setSpawningId(board.id);
    try {
      const linkName = sanitizeLinkName(undefined, board.title);
      const prompt = [
        formatDesignAdoptPrompt(board),
        '',
        '定稿 HTML 原型参考：',
        '```html',
        board.html.slice(0, 16000),
        '```',
      ].join('\n');
      const created = await engine.createSession(workerId, {
        title: `落地：${board.title}`,
        text: prompt,
        cwd: session?.cwd,
        projectId: session?.projectId ?? undefined,
        runtime: session?.runtime,
        model: session?.model,
        thinking: session?.thinking,
        approvalMode: session?.approvalMode,
        parentSessionId: sessionId,
        parentWorkerId: workerId,
        linkName,
      });
      openLinked({ workerId, sessionId: created.id });
    } catch (err) {
      reportError(err);
    } finally {
      setSpawningId(null);
    }
  };

  const invScale = Math.max(1, Number((1 / Math.max(0.35, zoom)).toFixed(2)));

  return (
    <div
      data-testid="design-pane"
      onMouseDown={() => onFocusPane?.()}
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-app select-none"
    >
      {/* Top Compact Toolbar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line bg-panel/90 px-2.5 text-[12px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className="text-[13px]">🎨</span>
          <span className="truncate font-medium text-ink">
            {doc?.title || session?.title || 'Design 画布'}
          </span>
          {artboards.length > 0 && (
            <span className="shrink-0 rounded-full bg-active px-1.5 py-0.2 text-[10.5px] tabular-nums text-subtle">
              {artboards.length} 画板
            </span>
          )}
        </div>

        {/* Mode Switcher: Live Interaction vs Circle-to-Modify */}
        <div
          role="group"
          aria-label="画布操作模式"
          className="flex shrink-0 items-center rounded-lg border border-line bg-app p-0.5 text-[11.5px]"
        >
          <button
            type="button"
            data-testid="design-mode-play"
            onClick={() => setMode('play')}
            title="直接在画板内点击按钮、输入和滚动，体验真实交互"
            className={`flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              mode === 'play'
                ? 'bg-panel font-medium text-ink shadow-xs'
                : 'text-subtle hover:text-ink'
            }`}
          >
            <span>👆</span>
            <span>交互体验</span>
          </button>
          <button
            type="button"
            data-testid="design-mode-select"
            onClick={() => setMode('select')}
            title="点选任意元素或拖拽框选局部区域，打点写修改意见并批量发给 Agent"
            className={`flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              mode === 'select'
                ? 'bg-accent font-medium text-white shadow-xs'
                : 'text-subtle hover:text-ink'
            }`}
          >
            <span>🎯</span>
            <span>圈选修改</span>
            {pins.length > 0 && (
              <span
                className={`ml-0.5 rounded-full px-1.2 text-[10px] font-semibold tabular-nums ${
                  mode === 'select' ? 'bg-white/25 text-white' : 'bg-accent/15 text-accent'
                }`}
              >
                {pins.length}
              </span>
            )}
          </button>
        </div>

        {/* Zoom & Fit Controls */}
        <div className="flex shrink-0 items-center gap-0.5 text-[11px] text-subtle">
          <button
            type="button"
            onClick={() => adjustZoom(-0.15)}
            title="缩小画布"
            className="grid h-6 w-6 place-items-center rounded hover:bg-hover hover:text-ink"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 40, y: 36 });
            }}
            title="重置为 100% 比例"
            className="min-w-[42px] rounded px-1 py-0.5 text-center font-mono tabular-nums hover:bg-hover hover:text-ink"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => adjustZoom(0.15)}
            title="放大画布"
            className="grid h-6 w-6 place-items-center rounded hover:bg-hover hover:text-ink"
          >
            +
          </button>
          {artboards.length > 0 && (
            <button
              type="button"
              onClick={() => fitToStage(artboards)}
              title="适应全部画板"
              className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              适应
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadDoc(false)}
            title="刷新画板"
            aria-label="刷新画板"
            className="grid h-6 w-6 place-items-center rounded hover:bg-hover hover:text-ink"
          >
            <Icon name="refresh" size={12.5} />
          </button>
        </div>
      </div>

      {/* Mode Hint Banner when in Circle-to-Modify mode */}
      {mode === 'select' && artboards.length > 0 && (
        <div className="flex shrink-0 items-center justify-between border-b border-accent/25 bg-accent/8 px-3 py-1 text-[11.5px] text-ink">
          <span>
            <strong className="font-medium text-accent">圈选修改模式：</strong>
            悬停单击元素或按住拖拽框选任意区域，可跨多个方案连续打点（按住空格键拖拽平移画布）
          </span>
          <button
            type="button"
            onClick={() => setMode('play')}
            className="text-subtle underline-offset-2 hover:text-ink hover:underline"
          >
            退出圈选
          </button>
        </div>
      )}

      {/* Infinite Canvas Stage */}
      <div
        ref={stageRef}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const rect = stageRef.current?.getBoundingClientRect();
            const factor = e.deltaY < 0 ? 1.08 : 0.92;
            const nextZoom = Math.max(0.2, Math.min(2, Number((zoom * factor).toFixed(3))));
            if (rect) {
              const cx = e.clientX - rect.left;
              const cy = e.clientY - rect.top;
              const scaleRatio = nextZoom / zoom;
              setPan((p) => ({
                x: Math.round(cx - (cx - p.x) * scaleRatio),
                y: Math.round(cy - (cy - p.y) * scaleRatio),
              }));
            }
            setZoom(nextZoom);
            return;
          }
          setPan((p) => ({
            x: p.x - e.deltaX,
            y: p.y - e.deltaY,
          }));
        }}
        onMouseDown={(e) => {
          const isMiddle = e.button === 1;
          const isBg =
            e.button === 0 &&
            (spaceHeld || (e.target as HTMLElement | null)?.dataset.canvasStage === 'true');
          if (!isMiddle && !isBg) return;
          e.preventDefault();
          setIsPanning(true);
          panDragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: pan.x,
            origY: pan.y,
          };
          const onMove = (ev: MouseEvent) => {
            const d = panDragRef.current;
            if (!d) return;
            setPan({
              x: d.origX + (ev.clientX - d.startX),
              y: d.origY + (ev.clientY - d.startY),
            });
          };
          const onUp = () => {
            panDragRef.current = null;
            setIsPanning(false);
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        }}
        data-canvas-stage="true"
        style={{
          backgroundImage: 'radial-gradient(circle, rgba(128,128,128,0.22) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
          backgroundPosition: `${pan.x % 20}px ${pan.y % 20}px`,
        }}
        className={`relative min-h-0 flex-1 overflow-hidden ${
          isPanning ? 'cursor-grabbing' : spaceHeld ? 'cursor-grab' : 'cursor-default'
        }`}
      >
        {loading && !doc ? (
          <div className="grid h-full place-items-center text-[12.5px] text-subtle">
            正在加载 Design 画布…
          </div>
        ) : artboards.length === 0 ? (
          <div
            data-canvas-stage="true"
            className="grid h-full place-items-center p-6 text-center"
          >
            <div className="max-w-sm space-y-3 rounded-2xl border border-line bg-panel/95 p-5 shadow-sm">
              <div className="text-2xl">🎨</div>
              <div className="text-[13.5px] font-medium text-ink">纯净 Design 对比画布</div>
              <p className="text-[12px] leading-relaxed text-subtle">
                让 Agent 先出 2～3 版可交互界面方案在画布上并排对比，直接点击体验，或者用「圈选修改」框选局部元素打点反馈，拍板后再写正式代码。
              </p>
              <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() =>
                    engine.setDraft(
                      workerId,
                      sessionId,
                      '请先不要改正式代码，用 design_canvas 在右侧画布出 A/B 两版可交互界面方案供我对比和圈选修改：',
                    )
                  }
                  className="rounded-lg border border-line bg-app px-2.5 py-1.5 text-[11.5px] text-ink hover:bg-hover"
                >
                  填入「出 A/B 两版方案对比」指令
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div
            data-canvas-stage="true"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: '0 0',
              gap: `${ARTBOARD_GAP}px`,
            }}
            className="absolute left-0 top-0 flex items-start"
          >
            {artboards.map((board) => {
              const boardPins = pins.filter((p) => p.artboardId === board.id);
              const activeDraft = draftPin?.artboardId === board.id ? draftPin : null;

              return (
                <div
                  key={board.id}
                  data-testid={`design-artboard-${board.id}`}
                  style={{ width: board.width }}
                  className="flex shrink-0 flex-col"
                >
                  {/* Artboard Header Strip */}
                  <div
                    style={{
                      transform: `scale(${Math.min(1.5, invScale)})`,
                      transformOrigin: 'bottom left',
                      width: `${(100 / Math.min(1.5, invScale)).toFixed(2)}%`,
                    }}
                    className="mb-2.5 flex items-center justify-between gap-2"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[13px] font-semibold text-ink">
                        {board.title}
                      </span>
                      <span className="shrink-0 rounded bg-panel/90 px-1.5 py-0.5 font-mono text-[10.5px] text-subtle ring-1 ring-line">
                        {board.width}×{board.height}
                      </span>
                      {board.subtitle && (
                        <span className="truncate text-[11.5px] text-subtle" title={board.subtitle}>
                          · {board.subtitle}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`design-adopt-${board.id}`}
                        onClick={() => void handleAdoptInPlace(board)}
                        title="在当前会话拍板选定此画板，让 Agent 按此定稿直接改正式代码"
                        className="rounded-md border border-line bg-panel px-2 py-1 text-[11px] font-medium text-ink shadow-2xs hover:border-accent/50 hover:bg-hover"
                      >
                        ✓ 拍板落地
                      </button>
                      <button
                        type="button"
                        data-testid={`design-spawn-${board.id}`}
                        disabled={spawningId === board.id}
                        onClick={() => void handleSpawnChildToImplement(board)}
                        title="保留当前设计会话，派生一张关联子会话卡去落地这个方案"
                        className="rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-subtle shadow-2xs hover:bg-hover hover:text-ink disabled:opacity-50"
                      >
                        {spawningId === board.id ? '开卡中…' : '⑂ 开子卡落地'}
                      </button>
                    </div>
                  </div>

                  {/* Artboard Frame */}
                  <div
                    style={{ width: board.width, height: board.height }}
                    className={`relative overflow-visible rounded-xl border bg-white shadow-xl transition-shadow ${
                      mode === 'select'
                        ? 'border-accent/60 ring-2 ring-accent/20'
                        : 'border-line-strong/60'
                    }`}
                  >
                    <div className="h-full w-full overflow-hidden rounded-[11px]">
                      <iframe
                        ref={(el) => {
                          iframeRefs.current[board.id] = el;
                        }}
                        title={board.title}
                        sandbox="allow-scripts"
                        srcDoc={srcDocMap[board.id]}
                        onLoad={(e) => {
                          try {
                            e.currentTarget.contentWindow?.postMessage(
                              { type: 'nopear-design-mode', mode: modeRef.current },
                              '*',
                            );
                          } catch {
                            // Ignore
                          }
                        }}
                        style={{
                          width: board.width,
                          height: board.height,
                          pointerEvents: spaceHeld || isPanning ? 'none' : 'auto',
                        }}
                        className="block border-0 bg-white"
                      />
                    </div>

                    {/* Saved Pin Highlights & Numbered Badges */}
                    <div className="pointer-events-none absolute inset-0 z-10">
                      {boardPins.map((pin) => {
                        const r = pin.selection.rect;
                        const isEditing = editingPinId === pin.id;
                        return (
                          <div key={pin.id}>
                            <div
                              style={{
                                left: r.x,
                                top: r.y,
                                width: r.w,
                                height: r.h,
                              }}
                              className="absolute rounded border-2 border-accent bg-accent/10"
                            />
                            <div
                              style={{
                                left: Math.max(0, r.x - 10),
                                top: Math.max(0, r.y - 10),
                                transform: `scale(${invScale})`,
                                transformOrigin: 'top left',
                              }}
                              className="pointer-events-auto absolute z-20"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingPinId((cur) => (cur === pin.id ? null : pin.id))
                                }
                                title={`#${pin.index}: ${pin.comment}`}
                                className="flex h-6 min-w-6 items-center justify-center rounded-full bg-accent px-1.5 text-[11px] font-bold text-white shadow-md ring-2 ring-white hover:brightness-110"
                              >
                                #{pin.index}
                              </button>

                              {isEditing && (
                                <div className="mt-1.5 w-64 rounded-xl border border-line bg-panel p-2.5 text-ink shadow-xl">
                                  <div className="mb-1 flex items-center justify-between gap-1 text-[11px] text-subtle">
                                    <span className="truncate font-mono">{pin.selection.selector}</span>
                                    <button
                                      type="button"
                                      onClick={() => removePin(pin.id)}
                                      className="shrink-0 text-red-500 hover:underline"
                                    >
                                      删除
                                    </button>
                                  </div>
                                  <textarea
                                    autoFocus
                                    rows={2}
                                    value={pin.comment}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setPins((prev) =>
                                        prev.map((p) => (p.id === pin.id ? { ...p, comment: val } : p)),
                                      );
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' && !e.shiftKey) {
                                        e.preventDefault();
                                        setEditingPinId(null);
                                      }
                                    }}
                                    className="input w-full resize-none py-1.5 text-[12px]"
                                  />
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}

                      {/* Active Newly-Circled Selection & Inline Comment Popover */}
                      {activeDraft && (
                        <div>
                          <div
                            style={{
                              left: activeDraft.selection.rect.x,
                              top: activeDraft.selection.rect.y,
                              width: activeDraft.selection.rect.w,
                              height: activeDraft.selection.rect.h,
                            }}
                            className="absolute rounded border-2 border-dashed border-accent bg-accent/14"
                          />
                          <div
                            data-testid="design-pin-popover"
                            style={{
                              left: Math.min(
                                Math.max(8, activeDraft.selection.rect.x),
                                Math.max(8, board.width - 280 * invScale),
                              ),
                              top: Math.min(
                                board.height - 20,
                                activeDraft.selection.rect.y + activeDraft.selection.rect.h + 10,
                              ),
                              transform: `scale(${invScale})`,
                              transformOrigin: 'top left',
                            }}
                            className="pointer-events-auto absolute z-30 w-72 rounded-xl border border-line-strong bg-panel p-3 text-ink shadow-2xl select-text"
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-1.5 text-[11px]">
                              <span className="inline-flex min-w-0 items-center gap-1.5">
                                <span className="rounded-full bg-accent px-1.5 py-0.2 text-[10px] font-bold text-white">
                                  #{pins.length + 1}
                                </span>
                                <span className="truncate font-mono text-subtle" title={activeDraft.selection.selector}>
                                  {activeDraft.selection.selector}
                                </span>
                              </span>
                              <button
                                type="button"
                                onClick={() => setDraftPin(null)}
                                className="text-subtle hover:text-ink"
                              >
                                <Icon name="x" size={12} />
                              </button>
                            </div>
                            {activeDraft.selection.textPreview && (
                              <div className="mb-1.5 truncate rounded bg-app px-2 py-0.5 text-[11px] text-subtle">
                                “{activeDraft.selection.textPreview}”
                              </div>
                            )}
                            <textarea
                              autoFocus
                              rows={2}
                              data-testid="design-pin-input"
                              placeholder="这里想怎么改？（Enter 记入批注，⌘Enter 立即发送）"
                              value={activeDraft.comment}
                              onChange={(e) =>
                                setDraftPin((cur) => (cur ? { ...cur, comment: e.target.value } : null))
                              }
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setDraftPin(null);
                                  return;
                                }
                                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                                  e.preventDefault();
                                  const next = commitDraftPin();
                                  if (next) void sendAnnotations(next);
                                  return;
                                }
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault();
                                  commitDraftPin();
                                }
                              }}
                              className="input w-full resize-none py-1.5 text-[12.5px]"
                            />
                            <div className="mt-2 flex items-center justify-end gap-1.5 text-[11.5px]">
                              <button
                                type="button"
                                onClick={() => setDraftPin(null)}
                                className="rounded-lg px-2 py-1 text-subtle hover:bg-hover hover:text-ink"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                data-testid="design-pin-add"
                                disabled={!activeDraft.comment.trim()}
                                onClick={() => {
                                  commitDraftPin();
                                }}
                                className="rounded-lg border border-line bg-app px-2.5 py-1 font-medium text-ink hover:bg-hover disabled:opacity-40"
                              >
                                + 继续圈选
                              </button>
                              <button
                                type="button"
                                data-testid="design-pin-send-now"
                                disabled={!activeDraft.comment.trim() || sending}
                                onClick={() => {
                                  const next = commitDraftPin();
                                  if (next) void sendAnnotations(next);
                                }}
                                className="rounded-lg bg-accent px-2.5 py-1 font-medium text-white hover:brightness-105 disabled:opacity-40"
                              >
                                直接发送
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Floating Batch Submission Bar */}
      {pins.length > 0 && (
        <div
          data-testid="design-batch-bar"
          className="z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line bg-panel/95 px-3 py-2 shadow-lg"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {pins.map((p) => (
              <span
                key={p.id}
                className="inline-flex max-w-[230px] items-center gap-1 rounded-full border border-line bg-app px-2 py-0.5 text-[11.5px]"
              >
                <span className="font-semibold text-accent">#{p.index}</span>
                <span className="truncate text-subtle">{p.artboardTitle}:</span>
                <span className="truncate text-ink">{p.comment}</span>
                <button
                  type="button"
                  onClick={() => removePin(p.id)}
                  aria-label={`移除批注 #${p.index}`}
                  className="ml-0.5 text-subtle hover:text-ink"
                >
                  ×
                </button>
              </span>
            ))}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setPins([]);
                setEditingPinId(null);
              }}
              className="rounded-lg px-2 py-1 text-[12px] text-subtle hover:bg-hover hover:text-ink"
            >
              清空
            </button>
            <button
              type="button"
              data-testid="design-batch-submit"
              disabled={sending}
              onClick={() => void sendAnnotations()}
              className="rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-white shadow-xs hover:brightness-105 disabled:opacity-50"
            >
              {sending ? '发送中…' : `发送修改意见 (${pins.length})`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
