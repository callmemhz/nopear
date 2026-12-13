import { create } from 'zustand';
import { sessionKey } from '@nopear/protocol';
import type { SplitDirection, WorkbenchPreset } from '../lib/desktop';

export interface SessionRef {
  workerId: string;
  sessionId: string;
}

export function refKey(ref: SessionRef): string {
  return sessionKey(ref.workerId, ref.sessionId);
}

export function sameRef(a: SessionRef | null | undefined, b: SessionRef | null | undefined): boolean {
  if (!a || !b) return false;
  return a.workerId === b.workerId && a.sessionId === b.sessionId;
}

export interface DraftPrefill {
  workerId?: string;
  projectId?: string;
}

export interface PaneTab {
  id: string;
  session: SessionRef | null;
  prefill?: DraftPrefill;
}

export interface PaneLeaf {
  kind: 'leaf';
  id: string;
  tabs: PaneTab[];
  activeTabId: string;
}

export interface SplitBranch {
  kind: 'split';
  id: string;
  direction: SplitDirection;
  ratio: number; // 0.15 .. 0.85
  first: SplitNode;
  second: SplitNode;
}

export type SplitNode = PaneLeaf | SplitBranch;

export type PaneDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center' | 'swap';

export type WorkbenchDragPayload =
  | { kind: 'session'; session: SessionRef }
  | { kind: 'tab'; paneId: string; tabId: string }
  | { kind: 'pane'; paneId: string };

export const DRAG_MIME = 'application/x-nopear-workbench';

let idSeq = 0;
function makeId(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${idSeq.toString(36)}`;
}

export function createDraftTab(prefill?: DraftPrefill): PaneTab {
  return { id: makeId('tab'), session: null, ...(prefill ? { prefill } : {}) };
}

export function createSessionTab(session: SessionRef): PaneTab {
  return { id: makeId('tab'), session };
}

export function createLeaf(opts?: { id?: string; tabs?: PaneTab[]; activeTabId?: string; session?: SessionRef | null; prefill?: DraftPrefill }): PaneLeaf {
  const id = opts?.id ?? makeId('pane');
  const tabs =
    opts?.tabs && opts.tabs.length > 0
      ? opts.tabs
      : [opts?.session ? createSessionTab(opts.session) : createDraftTab(opts?.prefill)];
  const activeTabId =
    opts?.activeTabId && tabs.some((t) => t.id === opts.activeTabId) ? opts.activeTabId : tabs[0]!.id;
  return { kind: 'leaf', id, tabs, activeTabId };
}

export function getActiveTab(leaf: PaneLeaf): PaneTab {
  return leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0]!;
}

export function collectLeaves(node: SplitNode): PaneLeaf[] {
  return node.kind === 'leaf' ? [node] : [...collectLeaves(node.first), ...collectLeaves(node.second)];
}

export function findLeaf(node: SplitNode, paneId: string): PaneLeaf | undefined {
  if (node.kind === 'leaf') return node.id === paneId ? node : undefined;
  return findLeaf(node.first, paneId) ?? findLeaf(node.second, paneId);
}

export function topLeftLeafId(node: SplitNode): string {
  return node.kind === 'leaf' ? node.id : topLeftLeafId(node.first);
}

export function topEdgeLeafIds(node: SplitNode): Set<string> {
  if (node.kind === 'leaf') return new Set([node.id]);
  if (node.direction === 'horizontal') {
    return new Set([...topEdgeLeafIds(node.first), ...topEdgeLeafIds(node.second)]);
  }
  return topEdgeLeafIds(node.first);
}

export function modifyLeaf(node: SplitNode, paneId: string, fn: (leaf: PaneLeaf) => PaneLeaf): SplitNode {
  if (node.kind === 'leaf') return node.id === paneId ? fn(node) : node;
  const first = modifyLeaf(node.first, paneId, fn);
  const second = modifyLeaf(node.second, paneId, fn);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function updateBranchRatio(node: SplitNode, branchId: string, ratio: number): SplitNode {
  if (node.kind === 'leaf') return node;
  if (node.id === branchId) {
    return { ...node, ratio: Math.min(0.85, Math.max(0.15, ratio)) };
  }
  return {
    ...node,
    first: updateBranchRatio(node.first, branchId, ratio),
    second: updateBranchRatio(node.second, branchId, ratio),
  };
}

export function splitPaneNode(
  node: SplitNode,
  targetPaneId: string,
  direction: SplitDirection,
  newLeaf: PaneLeaf,
  insertFirst = false,
): SplitNode {
  if (node.kind === 'leaf') {
    if (node.id !== targetPaneId) return node;
    return {
      kind: 'split',
      id: makeId('split'),
      direction,
      ratio: 0.5,
      first: insertFirst ? newLeaf : node,
      second: insertFirst ? node : newLeaf,
    };
  }
  return {
    ...node,
    first: splitPaneNode(node.first, targetPaneId, direction, newLeaf, insertFirst),
    second: splitPaneNode(node.second, targetPaneId, direction, newLeaf, insertFirst),
  };
}

export function closePaneNode(node: SplitNode, paneId: string): { root: SplitNode; nextFocusId: string } {
  const leaves = collectLeaves(node);
  if (leaves.length <= 1) {
    const reset = createLeaf({ id: leaves[0]?.id });
    return { root: reset, nextFocusId: reset.id };
  }
  const idx = leaves.findIndex((l) => l.id === paneId);
  const neighbor = leaves[idx > 0 ? idx - 1 : 1] ?? leaves[0]!;

  function removeRec(cur: SplitNode): SplitNode | null {
    if (cur.kind === 'leaf') return cur.id === paneId ? null : cur;
    const f = removeRec(cur.first);
    const s = removeRec(cur.second);
    if (!f && !s) return null;
    if (!f) return s;
    if (!s) return f;
    return { ...cur, first: f, second: s };
  }

  const next = removeRec(node) ?? createLeaf();
  return { root: next, nextFocusId: neighbor.id };
}

export function swapLeavesNode(node: SplitNode, paneA: string, paneB: string): SplitNode {
  if (paneA === paneB) return node;
  const leafA = findLeaf(node, paneA);
  const leafB = findLeaf(node, paneB);
  if (!leafA || !leafB) return node;

  function swapRec(cur: SplitNode): SplitNode {
    if (cur.kind === 'leaf') {
      if (cur.id === paneA) return leafB!;
      if (cur.id === paneB) return leafA!;
      return cur;
    }
    return { ...cur, first: swapRec(cur.first), second: swapRec(cur.second) };
  }

  return swapRec(node);
}

export function insertTabsIntoLeaf(
  leaf: PaneLeaf,
  incoming: PaneTab[],
  insertionIndex?: number,
): PaneLeaf {
  if (incoming.length === 0) return leaf;
  // If leaf only has a single blank draft tab (no session, no prefill), replace that placeholder tab cleanly
  const isSingleEmptyDraft =
    leaf.tabs.length === 1 && leaf.tabs[0]!.session === null && !leaf.tabs[0]!.prefill;
  const baseTabs = isSingleEmptyDraft ? [] : [...leaf.tabs];

  let focusTabId = leaf.activeTabId;
  let pos =
    insertionIndex !== undefined
      ? Math.max(0, Math.min(baseTabs.length, insertionIndex))
      : baseTabs.length;

  for (const tab of incoming) {
    if (tab.session) {
      const existingIdx = baseTabs.findIndex((t) => sameRef(t.session, tab.session));
      if (existingIdx >= 0) {
        const [moved] = baseTabs.splice(existingIdx, 1);
        const adjusted = insertionIndex !== undefined ? Math.max(0, Math.min(baseTabs.length, existingIdx < pos ? pos - 1 : pos)) : existingIdx;
        baseTabs.splice(adjusted, 0, moved!);
        focusTabId = moved!.id;
        pos = adjusted + 1;
        continue;
      }
    }
    const freshTab: PaneTab = baseTabs.some((t) => t.id === tab.id)
      ? { ...tab, id: makeId('tab') }
      : tab;
    baseTabs.splice(pos, 0, freshTab);
    focusTabId = freshTab.id;
    pos += 1;
  }

  return {
    ...leaf,
    tabs: baseTabs.length > 0 ? baseTabs : [createDraftTab()],
    activeTabId: focusTabId,
  };
}

export function applyDropOnTree(
  root: SplitNode,
  payload: WorkbenchDragPayload,
  targetPaneId: string,
  zone: PaneDropZone,
  tabInsertionIndex?: number,
): { root: SplitNode; focusedPaneId: string } {
  if (!findLeaf(root, targetPaneId)) {
    return { root, focusedPaneId: collectLeaves(root)[0]!.id };
  }

  // 1) Dropping a session from Sidebar
  if (payload.kind === 'session') {
    const tab = createSessionTab(payload.session);
    if (zone === 'center' || zone === 'swap') {
      const next = modifyLeaf(root, targetPaneId, (l) => insertTabsIntoLeaf(l, [tab], tabInsertionIndex));
      return { root: next, focusedPaneId: targetPaneId };
    }
    const dir: SplitDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
    const insertFirst = zone === 'left' || zone === 'top';
    const newLeaf = createLeaf({ tabs: [tab], activeTabId: tab.id });
    return {
      root: splitPaneNode(root, targetPaneId, dir, newLeaf, insertFirst),
      focusedPaneId: newLeaf.id,
    };
  }

  // 2) Dragging an individual Tab
  if (payload.kind === 'tab') {
    const srcLeaf = findLeaf(root, payload.paneId);
    const srcIdx = srcLeaf?.tabs.findIndex((t) => t.id === payload.tabId) ?? -1;
    if (!srcLeaf || srcIdx < 0) return { root, focusedPaneId: targetPaneId };
    const draggedTab = srcLeaf.tabs[srcIdx]!;

    // Reorder within the SAME pane group
    if (payload.paneId === targetPaneId) {
      if (zone === 'center') {
        const next = modifyLeaf(root, targetPaneId, (l) => {
          const list = [...l.tabs];
          const curIdx = list.findIndex((t) => t.id === payload.tabId);
          if (curIdx < 0) return l;
          const [removed] = list.splice(curIdx, 1);
          const rawDest = tabInsertionIndex ?? list.length;
          const dest = Math.max(0, Math.min(list.length, curIdx < rawDest ? rawDest - 1 : rawDest));
          list.splice(dest, 0, removed!);
          return { ...l, tabs: list, activeTabId: removed!.id };
        });
        return { root: next, focusedPaneId: targetPaneId };
      }
      if (zone === 'swap' || srcLeaf.tabs.length <= 1) {
        return { root, focusedPaneId: targetPaneId };
      }
      // Tear off tab from its own multi-tab group to an edge split!
      const stripped = modifyLeaf(root, srcLeaf.id, (l) => {
        const rem = l.tabs.filter((t) => t.id !== draggedTab.id);
        const nextActive = l.activeTabId === draggedTab.id ? rem[Math.min(srcIdx, rem.length - 1)]!.id : l.activeTabId;
        return { ...l, tabs: rem, activeTabId: nextActive };
      });
      const dir: SplitDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
      const insertFirst = zone === 'left' || zone === 'top';
      const newLeaf = createLeaf({ tabs: [draggedTab], activeTabId: draggedTab.id });
      return {
        root: splitPaneNode(stripped, targetPaneId, dir, newLeaf, insertFirst),
        focusedPaneId: newLeaf.id,
      };
    }

    // Moving/swapping tab across DIFFERENT pane groups
    if (zone === 'swap') {
      return { root: swapLeavesNode(root, payload.paneId, targetPaneId), focusedPaneId: payload.paneId };
    }

    let afterRemove = root;
    if (srcLeaf.tabs.length > 1) {
      afterRemove = modifyLeaf(root, srcLeaf.id, (l) => {
        const rem = l.tabs.filter((t) => t.id !== draggedTab.id);
        const nextActive = l.activeTabId === draggedTab.id ? rem[Math.min(srcIdx, rem.length - 1)]!.id : l.activeTabId;
        return { ...l, tabs: rem, activeTabId: nextActive };
      });
    } else if (collectLeaves(root).length > 1) {
      afterRemove = closePaneNode(root, srcLeaf.id).root;
    }

    if (zone === 'center') {
      const merged = modifyLeaf(afterRemove, targetPaneId, (l) =>
        insertTabsIntoLeaf(l, [draggedTab], tabInsertionIndex),
      );
      return { root: merged, focusedPaneId: targetPaneId };
    }

    const dir: SplitDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
    const insertFirst = zone === 'left' || zone === 'top';
    const newLeaf = createLeaf({ tabs: [draggedTab], activeTabId: draggedTab.id });
    return {
      root: splitPaneNode(afterRemove, targetPaneId, dir, newLeaf, insertFirst),
      focusedPaneId: newLeaf.id,
    };
  }

  // 3) Dragging an entire Pane Group (`payload.kind === 'pane'`)
  if (payload.paneId === targetPaneId) return { root, focusedPaneId: targetPaneId };
  const srcLeaf = findLeaf(root, payload.paneId);
  if (!srcLeaf) return { root, focusedPaneId: targetPaneId };

  if (zone === 'swap') {
    return { root: swapLeavesNode(root, payload.paneId, targetPaneId), focusedPaneId: payload.paneId };
  }

  const pruned = closePaneNode(root, payload.paneId).root;
  if (zone === 'center') {
    const merged = modifyLeaf(pruned, targetPaneId, (l) =>
      insertTabsIntoLeaf(l, srcLeaf.tabs, tabInsertionIndex),
    );
    return { root: merged, focusedPaneId: targetPaneId };
  }

  const dir: SplitDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
  const insertFirst = zone === 'left' || zone === 'top';
  return {
    root: splitPaneNode(pruned, targetPaneId, dir, srcLeaf, insertFirst),
    focusedPaneId: srcLeaf.id,
  };
}

export function buildPresetNode(preset: WorkbenchPreset, currentRoot: SplitNode): { root: SplitNode; focusedPaneId: string } {
  const existingLeaves = collectLeaves(currentRoot);
  const pool: PaneLeaf[] = [...existingLeaves];
  const take = (): PaneLeaf => pool.shift() ?? createLeaf();

  if (preset === 'single') {
    // Merge all tabs from all panes into a single group so zero open tabs are lost!
    const allTabs: PaneTab[] = [];
    for (const l of existingLeaves) {
      for (const t of l.tabs) {
        if (t.session && allTabs.some((x) => sameRef(x.session, t.session))) continue;
        allTabs.push(t);
      }
    }
    const single = createLeaf({
      id: existingLeaves[0]?.id,
      tabs: allTabs.length > 0 ? allTabs : [createDraftTab()],
      activeTabId: existingLeaves[0]?.activeTabId,
    });
    return { root: single, focusedPaneId: single.id };
  }

  if (preset === 'twoColumns') {
    const a = take();
    const b = take();
    return {
      root: { kind: 'split', id: makeId('split'), direction: 'horizontal', ratio: 0.5, first: a, second: b },
      focusedPaneId: a.id,
    };
  }

  if (preset === 'twoRows') {
    const a = take();
    const b = take();
    return {
      root: { kind: 'split', id: makeId('split'), direction: 'vertical', ratio: 0.5, first: a, second: b },
      focusedPaneId: a.id,
    };
  }

  // grid2x2
  const tl = take();
  const tr = take();
  const bl = take();
  const br = take();
  return {
    root: {
      kind: 'split',
      id: makeId('split'),
      direction: 'vertical',
      ratio: 0.5,
      first: { kind: 'split', id: makeId('split'), direction: 'horizontal', ratio: 0.5, first: tl, second: tr },
      second: { kind: 'split', id: makeId('split'), direction: 'horizontal', ratio: 0.5, first: bl, second: br },
    },
    focusedPaneId: tl.id,
  };
}

export function computeBodyDropZone(x: number, y: number, width: number, height: number): PaneDropZone {
  if (width <= 0 || height <= 0) return 'center';
  const nx = x / width;
  const ny = y / height;
  const edge = 0.22;
  const dLeft = nx;
  const dRight = 1 - nx;
  const dTop = ny;
  const dBottom = 1 - ny;
  const minEdge = Math.min(dLeft, dRight, dTop, dBottom);
  if (minEdge < edge) {
    if (minEdge === dLeft) return 'left';
    if (minEdge === dRight) return 'right';
    if (minEdge === dTop) return 'top';
    return 'bottom';
  }
  return ny < 0.5 ? 'center' : 'swap';
}

// ---------------- Persisted Zustand Workbench Store ----------------

const STORAGE_KEY = 'nopear.desktop.workbench.v1';
const SIDEBAR_OPEN_KEY = 'nopear.desktop.sidebarOpen.v1';

interface SavedWorkbench {
  root: SplitNode;
  focusedPaneId: string;
}

function loadSavedWorkbench(): SavedWorkbench {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as SavedWorkbench;
        const leaves = collectLeaves(parsed.root);
        if (leaves.length > 0) {
          const validFocus = leaves.some((l) => l.id === parsed.focusedPaneId)
            ? parsed.focusedPaneId
            : leaves[0]!.id;
          return { root: parsed.root, focusedPaneId: validFocus };
        }
      }
    }
  } catch {
    // Fallback
  }
  const initial = createLeaf();
  return { root: initial, focusedPaneId: initial.id };
}

function loadSidebarOpen(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const v = localStorage.getItem(SIDEBAR_OPEN_KEY);
      if (v === '0') return false;
    }
  } catch {
    // Fallback
  }
  return true;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSaveWorkbench(root: SplitNode, focusedPaneId: string): void {
  if (typeof localStorage === 'undefined') return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ root, focusedPaneId }));
    } catch {
      // Ignore quota errors
    }
  }, 150);
}

export interface WorkbenchState {
  root: SplitNode;
  focusedPaneId: string;
  zoomedPaneId: string | null;
  sidebarOpen: boolean;

  setSidebarOpen(open: boolean): void;
  toggleSidebar(): void;
  focusPane(paneId: string): void;
  selectTab(paneId: string, tabId: string): void;
  addDraftTab(paneId?: string, prefill?: DraftPrefill): void;
  openNewSessionDraft(opts?: { workerId?: string; projectId?: string; inNewSplit?: boolean }): void;
  openSession(ref: SessionRef, opts?: { split?: SplitDirection; targetPaneId?: string; replaceActive?: boolean }): void;
  replaceTabWithSession(paneId: string, tabId: string, ref: SessionRef): void;
  closeTab(paneId?: string, tabId?: string): boolean;
  closeOtherTabs(paneId: string, keepTabId: string): void;
  closePane(paneId?: string): void;
  splitPane(paneId?: string, direction?: SplitDirection, session?: SessionRef): void;
  tearOffTab(paneId: string, tabId: string, direction: SplitDirection): void;
  updateRatio(branchId: string, ratio: number): void;
  resetRatio(branchId: string): void;
  toggleZoom(paneId?: string): void;
  cycleTab(forward: boolean): void;
  cyclePane(forward: boolean): void;
  applyPreset(preset: WorkbenchPreset): void;
  handleDrop(payload: WorkbenchDragPayload, targetPaneId: string, zone: PaneDropZone, tabInsertionIndex?: number): void;
}

const initialWb = loadSavedWorkbench();

export const useWorkbench = create<WorkbenchState>((set, get) => {
  const commit = (root: SplitNode, focusedPaneId: string, extra?: Partial<WorkbenchState>) => {
    scheduleSaveWorkbench(root, focusedPaneId);
    set({ root, focusedPaneId, ...extra });
  };

  return {
    root: initialWb.root,
    focusedPaneId: initialWb.focusedPaneId,
    zoomedPaneId: null,
    sidebarOpen: loadSidebarOpen(),

    setSidebarOpen(open) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(SIDEBAR_OPEN_KEY, open ? '1' : '0');
      } catch { /* ignore */ }
      set({ sidebarOpen: open });
    },

    toggleSidebar() {
      get().setSidebarOpen(!get().sidebarOpen);
    },

    focusPane(paneId) {
      const st = get();
      if (!findLeaf(st.root, paneId)) return;
      const zoomedPaneId = st.zoomedPaneId && st.zoomedPaneId !== paneId ? paneId : st.zoomedPaneId;
      commit(st.root, paneId, { zoomedPaneId });
    },

    selectTab(paneId, tabId) {
      const st = get();
      const next = modifyLeaf(st.root, paneId, (l) =>
        l.tabs.some((t) => t.id === tabId) ? { ...l, activeTabId: tabId } : l,
      );
      commit(next, paneId);
    },

    addDraftTab(paneId, prefill) {
      const st = get();
      const targetId = paneId && findLeaf(st.root, paneId) ? paneId : st.focusedPaneId;
      const tab = createDraftTab(prefill);
      const next = modifyLeaf(st.root, targetId, (l) => ({
        ...l,
        tabs: [...l.tabs, tab],
        activeTabId: tab.id,
      }));
      commit(next, targetId);
    },

    openNewSessionDraft(opts) {
      const st = get();
      const prefill =
        opts?.workerId || opts?.projectId
          ? { ...(opts.workerId ? { workerId: opts.workerId } : {}), ...(opts.projectId ? { projectId: opts.projectId } : {}) }
          : undefined;

      if (opts?.inNewSplit) {
        const newLeaf = createLeaf({ prefill });
        const next = splitPaneNode(st.root, st.focusedPaneId, 'horizontal', newLeaf);
        commit(next, newLeaf.id, { zoomedPaneId: null });
        return;
      }

      const focused = findLeaf(st.root, st.focusedPaneId) ?? collectLeaves(st.root)[0]!;
      const active = getActiveTab(focused);
      if (active.session === null) {
        // Reuse existing draft tab and update its prefill
        const next = modifyLeaf(st.root, focused.id, (l) => ({
          ...l,
          tabs: l.tabs.map((t) => (t.id === active.id ? { ...t, prefill } : t)),
        }));
        commit(next, focused.id);
      } else {
        get().addDraftTab(focused.id, prefill);
      }
    },

    openSession(ref, opts) {
      const st = get();
      if (opts?.split) {
        const baseId = opts.targetPaneId ?? st.focusedPaneId;
        const newLeaf = createLeaf({ session: ref });
        const next = splitPaneNode(st.root, baseId, opts.split, newLeaf);
        commit(next, newLeaf.id, { zoomedPaneId: null });
        return;
      }

      // If this session is ALREADY open in any group (and no explicit targetPaneId), activate & focus that tab!
      if (!opts?.targetPaneId && !opts?.replaceActive) {
        for (const leaf of collectLeaves(st.root)) {
          const hit = leaf.tabs.find((t) => sameRef(t.session, ref));
          if (hit) {
            const next = modifyLeaf(st.root, leaf.id, (l) => ({ ...l, activeTabId: hit.id }));
            commit(next, leaf.id);
            return;
          }
        }
      }

      const targetId =
        opts?.targetPaneId && findLeaf(st.root, opts.targetPaneId) ? opts.targetPaneId : st.focusedPaneId;
      const targetLeaf = findLeaf(st.root, targetId) ?? collectLeaves(st.root)[0]!;
      const active = getActiveTab(targetLeaf);

      if (opts?.replaceActive || active.session === null) {
        const next = modifyLeaf(st.root, targetLeaf.id, (l) => {
          const dup = l.tabs.find((t) => t.id !== active.id && sameRef(t.session, ref));
          if (dup) {
            return {
              ...l,
              tabs: l.tabs.filter((t) => t.id !== active.id),
              activeTabId: dup.id,
            };
          }
          return {
            ...l,
            tabs: l.tabs.map((t) => (t.id === active.id ? { id: t.id, session: ref } : t)),
            activeTabId: active.id,
          };
        });
        commit(next, targetLeaf.id);
        return;
      }

      const tab = createSessionTab(ref);
      const next = modifyLeaf(st.root, targetLeaf.id, (l) => insertTabsIntoLeaf(l, [tab]));
      commit(next, targetLeaf.id);
    },

    replaceTabWithSession(paneId, tabId, ref) {
      const st = get();
      const next = modifyLeaf(st.root, paneId, (l) => {
        const dup = l.tabs.find((t) => t.id !== tabId && sameRef(t.session, ref));
        if (dup) {
          return { ...l, tabs: l.tabs.filter((t) => t.id !== tabId), activeTabId: dup.id };
        }
        return {
          ...l,
          tabs: l.tabs.map((t) => (t.id === tabId ? { id: t.id, session: ref } : t)),
          activeTabId: tabId,
        };
      });
      commit(next, paneId);
    },

    closeTab(paneId, tabId) {
      const st = get();
      const targetPaneId = paneId ?? st.focusedPaneId;
      const leaf = findLeaf(st.root, targetPaneId);
      if (!leaf) return false;
      const targetTabId = tabId ?? leaf.activeTabId;
      const idx = leaf.tabs.findIndex((t) => t.id === targetTabId);
      if (idx < 0) return false;

      if (leaf.tabs.length > 1) {
        const rem = leaf.tabs.filter((t) => t.id !== targetTabId);
        const nextActive =
          leaf.activeTabId === targetTabId ? rem[Math.min(idx, rem.length - 1)]!.id : leaf.activeTabId;
        commit(
          modifyLeaf(st.root, leaf.id, (l) => ({ ...l, tabs: rem, activeTabId: nextActive })),
          leaf.id,
        );
        return true;
      }

      // Last tab in this group: if multiple split groups exist, close the group; otherwise reset to a clean draft tab
      if (collectLeaves(st.root).length > 1) {
        const { root, nextFocusId } = closePaneNode(st.root, leaf.id);
        commit(root, nextFocusId, { zoomedPaneId: st.zoomedPaneId === leaf.id ? null : st.zoomedPaneId });
        return true;
      }

      const tab = leaf.tabs[0]!;
      if (tab.session === null) return false;
      const fresh = createDraftTab();
      commit(
        modifyLeaf(st.root, leaf.id, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id })),
        leaf.id,
      );
      return true;
    },

    closeOtherTabs(paneId, keepTabId) {
      const st = get();
      const next = modifyLeaf(st.root, paneId, (l) => {
        const kept = l.tabs.find((t) => t.id === keepTabId);
        return kept ? { ...l, tabs: [kept], activeTabId: kept.id } : l;
      });
      commit(next, paneId);
    },

    closePane(paneId) {
      const st = get();
      const id = paneId ?? st.focusedPaneId;
      if (collectLeaves(st.root).length <= 1) return;
      const { root, nextFocusId } = closePaneNode(st.root, id);
      commit(root, nextFocusId, { zoomedPaneId: st.zoomedPaneId === id ? null : st.zoomedPaneId });
    },

    splitPane(paneId, direction = 'horizontal', session) {
      const st = get();
      const targetId = paneId && findLeaf(st.root, paneId) ? paneId : st.focusedPaneId;
      const newLeaf = createLeaf({ session: session ?? null });
      const next = splitPaneNode(st.root, targetId, direction, newLeaf);
      commit(next, newLeaf.id, { zoomedPaneId: null });
    },

    tearOffTab(paneId, tabId, direction) {
      const st = get();
      const res = applyDropOnTree(
        st.root,
        { kind: 'tab', paneId, tabId },
        paneId,
        direction === 'horizontal' ? 'right' : 'bottom',
      );
      commit(res.root, res.focusedPaneId, { zoomedPaneId: null });
    },

    updateRatio(branchId, ratio) {
      const st = get();
      const next = updateBranchRatio(st.root, branchId, ratio);
      commit(next, st.focusedPaneId);
    },

    resetRatio(branchId) {
      get().updateRatio(branchId, 0.5);
    },

    toggleZoom(paneId) {
      const st = get();
      if (collectLeaves(st.root).length <= 1) {
        set({ zoomedPaneId: null });
        return;
      }
      const target = paneId ?? st.focusedPaneId;
      set({ zoomedPaneId: st.zoomedPaneId === target ? null : target });
    },

    cycleTab(forward) {
      const st = get();
      const leaf = findLeaf(st.root, st.focusedPaneId);
      if (!leaf || leaf.tabs.length <= 1) return;
      const idx = leaf.tabs.findIndex((t) => t.id === leaf.activeTabId);
      const nextIdx = (idx + (forward ? 1 : leaf.tabs.length - 1)) % leaf.tabs.length;
      get().selectTab(leaf.id, leaf.tabs[nextIdx]!.id);
    },

    cyclePane(forward) {
      const st = get();
      const leaves = collectLeaves(st.root);
      if (leaves.length <= 1) return;
      const idx = Math.max(0, leaves.findIndex((l) => l.id === st.focusedPaneId));
      const nextIdx = (idx + (forward ? 1 : leaves.length - 1)) % leaves.length;
      get().focusPane(leaves[nextIdx]!.id);
    },

    applyPreset(preset) {
      const st = get();
      const res = buildPresetNode(preset, st.root);
      commit(res.root, res.focusedPaneId, { zoomedPaneId: null });
    },

    handleDrop(payload, targetPaneId, zone, tabInsertionIndex) {
      const st = get();
      const res = applyDropOnTree(st.root, payload, targetPaneId, zone, tabInsertionIndex);
      commit(res.root, res.focusedPaneId, { zoomedPaneId: null });
    },
  };
});
