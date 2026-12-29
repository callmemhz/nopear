import { create } from 'zustand';
import { sessionKey } from '@nopear/protocol';
import type { GroupSessionSeed } from '@nopear/core';
import type { SplitDirection, WorkbenchPreset } from '../lib/desktop';
import { fileViewerTargetKey, type FileViewerTarget } from '../lib/fileViewer';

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

export interface BrowserTabState {
  url: string;
  title?: string;
  /** When set, this tab hosts a remote machine's shared Chromium viewer (`openRemoteBrowser`). */
  workerId?: string;
  /** Session (`workerId/sessionId`) whose Agent opened / bound this browser tab. */
  callerKey?: string;
  /** Ephemeral runtime Electron `<webview>` `webContentsId` (stripped on load from localStorage). */
  wcId?: number;
}

export interface EmbeddedBrowserTab {
  id: string;
  browser: BrowserTabState;
}

export interface SessionBrowserDock {
  tabs: EmbeddedBrowserTab[];
  activeTabId: string;
  /** When true, the embedded right-hand browser drawer is folded away (chat takes 100% width) while `<webview>` stays alive in background! */
  collapsed: boolean;
  /** Width share of the embedded right-hand browser drawer inside the session pane (0.25 .. 0.75, default 0.5). */
  ratio: number;
}

export function draftBrowserKey(tabId: string): string {
  return `draft:${tabId}`;
}

export function browserOwnerKeyForTab(tab: Pick<PaneTab, 'id' | 'session' | 'browser' | 'file' | 'simulator' | 'design'> | undefined): string | null {
  if (!tab) return null;
  if (tab.session) return refKey(tab.session);
  if (tab.browser || tab.file || tab.simulator || tab.design) return null;
  return draftBrowserKey(tab.id);
}

export function parseSessionRefFromOwnerKey(ownerKey: string): SessionRef | null {
  if (!ownerKey || ownerKey.startsWith('draft:')) return null;
  const idx = ownerKey.indexOf('/');
  if (idx <= 0 || idx >= ownerKey.length - 1) return null;
  return { workerId: ownerKey.slice(0, idx), sessionId: ownerKey.slice(idx + 1) };
}

export interface FileViewerTabState {
  target: FileViewerTarget;
}

export interface SimulatorTabState {
  udid?: string;
  deviceName?: string;
}

export interface DesignTabState {
  target: SessionRef;
}

export interface PaneTab {
  id: string;
  session: SessionRef | null;
  prefill?: DraftPrefill;
  browser?: BrowserTabState;
  file?: FileViewerTabState;
  simulator?: SimulatorTabState;
  design?: DesignTabState;
}

/** True when a tab is a right-side / auxiliary viewer tab (Browser, File/Media/Markdown/PDF preview, iOS Simulator, or Design Canvas). */
export function isAuxiliaryTab(tab: PaneTab | undefined): boolean {
  return Boolean(tab && (tab.browser || tab.file || tab.simulator || tab.design));
}

export function isBlankDraftTab(tab: PaneTab | undefined): boolean {
  return Boolean(tab && tab.session === null && !tab.prefill && !isAuxiliaryTab(tab));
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
  | { kind: 'tab'; paneId: string; tabId: string; groupId?: string }
  | { kind: 'pane'; paneId: string }
  | { kind: 'group'; groupId: string };

export interface WorkbenchGroup {
  id: string;
  name: string;
  root: SplitNode;
  focusedPaneId: string;
  lastChatPaneId: string | null;
  zoomedPaneId: string | null;
  /** Last session configuration (`workerId`, `projectId`, `cwd`, `runtime`, `model`, `thinking`, `approvalMode`) used in this Group. */
  lastDefaults?: GroupSessionSeed;
}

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

export function createBrowserTab(url = 'http://localhost:5173', workerId?: string, callerKey?: string): PaneTab {
  return {
    id: makeId('tab'),
    session: null,
    browser: {
      url,
      ...(workerId ? { workerId } : {}),
      ...(callerKey ? { callerKey } : {}),
    },
  };
}

export function createFileViewerTab(target: FileViewerTarget): PaneTab {
  return { id: makeId('tab'), session: null, file: { target } };
}

export function createSimulatorTab(udid?: string): PaneTab {
  return { id: makeId('tab'), session: null, simulator: { ...(udid ? { udid } : {}) } };
}

export function createDesignTab(target: SessionRef): PaneTab {
  return { id: makeId('tab'), session: null, design: { target } };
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

/**
 * Resolve which split pane should receive chat navigations from the Sidebar (`/new` or clicking a session):
 * - Prefers `focusedPaneId` if its active tab is NOT an auxiliary viewer tab (Browser / FileViewer / Simulator).
 * - If the user just interacted with a right-side viewer pane, falls back to `lastChatPaneId` (or the first chat pane)
 *   so clicking a chat in the Sidebar never unexpectedly overwrites the right-side panel!
 */
export function resolveChatTargetLeaf(
  node: SplitNode,
  focusedPaneId: string,
  lastChatPaneId?: string | null,
): PaneLeaf {
  const leaves = collectLeaves(node);
  const focused = findLeaf(node, focusedPaneId) ?? leaves[0]!;
  if (!isAuxiliaryTab(getActiveTab(focused))) return focused;
  if (lastChatPaneId) {
    const lastChat = findLeaf(node, lastChatPaneId);
    if (lastChat && !isAuxiliaryTab(getActiveTab(lastChat))) return lastChat;
  }
  return leaves.find((l) => !isAuxiliaryTab(getActiveTab(l))) ?? focused;
}

/** Find an existing right-side / auxiliary viewer pane in the active Group so new previews/tools dock cleanly as tabs. */
export function findAuxiliaryLeaf(node: SplitNode): PaneLeaf | undefined {
  const leaves = collectLeaves(node);
  for (let i = leaves.length - 1; i >= 0; i--) {
    const leaf = leaves[i]!;
    if (isAuxiliaryTab(getActiveTab(leaf))) return leaf;
  }
  return undefined;
}

function topLeftLeafOf(node: SplitNode): PaneLeaf {
  return node.kind === 'leaf' ? node : topLeftLeafOf(node.first);
}

function isPureAuxiliaryLeaf(leaf: PaneLeaf): boolean {
  return leaf.tabs.length > 0 && leaf.tabs.every((t) => isAuxiliaryTab(t));
}

/**
 * Find an auxiliary viewer pane located IMMEDIATELY to the right of `sourcePaneId`:
 * Matches ONLY when `sourcePaneId`'s direct horizontal split parent has `branch.first.id === sourcePaneId`
 * and the top-left leaf of `branch.second` is a dedicated auxiliary viewer pane (never another chat pane!).
 * This guarantees each chat pane's Agent opens/reuses a BrowserPane directly on its OWN right side.
 */
export function findRightCompanionAuxiliaryLeaf(
  node: SplitNode,
  sourcePaneId: string,
): PaneLeaf | undefined {
  if (node.kind === 'leaf') return undefined;
  if (node.direction === 'horizontal' && node.first.id === sourcePaneId) {
    const rightCandidate = topLeftLeafOf(node.second);
    if (rightCandidate.id !== sourcePaneId && isPureAuxiliaryLeaf(rightCandidate)) {
      return rightCandidate;
    }
  }
  return (
    findRightCompanionAuxiliaryLeaf(node.first, sourcePaneId) ??
    findRightCompanionAuxiliaryLeaf(node.second, sourcePaneId)
  );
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
  // If leaf only has a single blank draft tab (no session, no prefill, no viewer), replace that placeholder tab cleanly
  const isSingleEmptyDraft = leaf.tabs.length === 1 && isBlankDraftTab(leaf.tabs[0]);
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

    // Moving tab across DIFFERENT pane groups:
    // Both `center` and `swap` merge the dragged tab into `targetPaneId` (only dragging a Group handle `kind === 'pane'` swaps entire groups!)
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

    if (zone === 'center' || zone === 'swap') {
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

  // 3) Dragging an entire Panel (`payload.kind === 'pane'`)
  if (payload.kind !== 'pane') return { root, focusedPaneId: targetPaneId };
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

export function tileGroupTabsNode(currentRoot: SplitNode): { root: SplitNode; focusedPaneId: string } {
  const allTabs: PaneTab[] = [];
  for (const l of collectLeaves(currentRoot)) {
    for (const t of l.tabs) {
      if (t.session && allTabs.some((x) => sameRef(x.session, t.session))) continue;
      allTabs.push(t);
    }
  }
  const meaningful = allTabs.filter((t) => t.session !== null || isAuxiliaryTab(t) || Boolean(t.prefill));
  const tabs = meaningful.length > 0 ? meaningful : allTabs.slice(0, 1);

  if (tabs.length <= 1) {
    const single = createLeaf({ tabs: tabs.length ? tabs : [createDraftTab()] });
    return { root: single, focusedPaneId: single.id };
  }
  if (tabs.length === 2) {
    const a = createLeaf({ tabs: [tabs[0]!], activeTabId: tabs[0]!.id });
    const b = createLeaf({ tabs: [tabs[1]!], activeTabId: tabs[1]!.id });
    return {
      root: { kind: 'split', id: makeId('split'), direction: 'horizontal', ratio: 0.5, first: a, second: b },
      focusedPaneId: a.id,
    };
  }
  if (tabs.length === 3) {
    const a = createLeaf({ tabs: [tabs[0]!], activeTabId: tabs[0]!.id });
    const b = createLeaf({ tabs: [tabs[1]!], activeTabId: tabs[1]!.id });
    const c = createLeaf({ tabs: [tabs[2]!], activeTabId: tabs[2]!.id });
    return {
      root: {
        kind: 'split',
        id: makeId('split'),
        direction: 'horizontal',
        ratio: 0.34,
        first: a,
        second: { kind: 'split', id: makeId('split'), direction: 'horizontal', ratio: 0.5, first: b, second: c },
      },
      focusedPaneId: a.id,
    };
  }
  const tl = createLeaf({ tabs: [tabs[0]!], activeTabId: tabs[0]!.id });
  const tr = createLeaf({ tabs: [tabs[1]!], activeTabId: tabs[1]!.id });
  const bl = createLeaf({ tabs: [tabs[2]!], activeTabId: tabs[2]!.id });
  const rest = tabs.slice(3);
  const br = createLeaf({ tabs: rest, activeTabId: rest[0]!.id });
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

const STORAGE_KEY_V2 = 'nopear.desktop.workbench.v2';
const LEGACY_STORAGE_KEY_V1 = 'nopear.desktop.workbench.v1';
const SIDEBAR_OPEN_KEY = 'nopear.desktop.sidebarOpen.v1';

interface SavedWorkbenchV2 {
  groups: Array<{
    id: string;
    name: string;
    root: SplitNode;
    focusedPaneId: string;
    lastDefaults?: GroupSessionSeed;
  }>;
  activeGroupId: string;
  sessionBrowsers?: Record<string, SessionBrowserDock>;
}

function stripEphemeralSessionBrowsers(
  raw: Record<string, SessionBrowserDock> | undefined,
): Record<string, SessionBrowserDock> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, SessionBrowserDock> = {};
  for (const [k, dock] of Object.entries(raw)) {
    if (!dock || !Array.isArray(dock.tabs) || dock.tabs.length === 0) continue;
    const tabs = dock.tabs
      .filter((t) => t && typeof t.id === 'string' && t.browser && typeof t.browser.url === 'string')
      .map((t) => ({
        id: t.id,
        browser: { ...t.browser, wcId: undefined },
      }));
    if (tabs.length === 0) continue;
    const activeTabId = tabs.some((t) => t.id === dock.activeTabId) ? dock.activeTabId : tabs[0]!.id;
    const ratio = typeof dock.ratio === 'number' && Number.isFinite(dock.ratio)
      ? Math.max(0.25, Math.min(0.75, dock.ratio))
      : 0.5;
    out[k] = {
      tabs,
      activeTabId,
      collapsed: Boolean(dock.collapsed),
      ratio,
    };
  }
  return out;
}

/**
 * Migrates any legacy detached `PaneTab.browser` tabs out of `group.root` into their adjacent / owning session's
 * embedded `sessionBrowsers[ownerKey]`, collapsing away pure-browser loose split panes so the workspace stays clean!
 */
function absorbLegacyDetachedBrowserTabs(
  groups: WorkbenchGroup[],
  baseBrowsers: Record<string, SessionBrowserDock>,
): { groups: WorkbenchGroup[]; sessionBrowsers: Record<string, SessionBrowserDock> } {
  const sessionBrowsers: Record<string, SessionBrowserDock> = { ...baseBrowsers };

  const appendToOwner = (ownerKey: string, bt: EmbeddedBrowserTab, makeActive: boolean) => {
    const cur = sessionBrowsers[ownerKey];
    if (!cur) {
      sessionBrowsers[ownerKey] = {
        tabs: [bt],
        activeTabId: bt.id,
        collapsed: false,
        ratio: 0.5,
      };
      return;
    }
    if (cur.tabs.some((x) => x.id === bt.id)) return;
    sessionBrowsers[ownerKey] = {
      ...cur,
      tabs: [...cur.tabs, bt],
      ...(makeActive ? { activeTabId: bt.id } : {}),
    };
  };

  const cleanedGroups = groups.map((g) => {
    const leaves = collectLeaves(g.root);
    const hasLegacyBrowserTab = leaves.some((l) => l.tabs.some((t) => Boolean(t.browser)));
    if (!hasLegacyBrowserTab) return g;

    const fallbackChatLeaf =
      leaves.find((l) => l.tabs.some((t) => Boolean(t.session))) ??
      leaves.find((l) => l.tabs.some((t) => !isAuxiliaryTab(t)));
    const fallbackOwnerKey = fallbackChatLeaf ? browserOwnerKeyForTab(getActiveTab(fallbackChatLeaf)) : null;

    let nextRoot = g.root;
    for (let i = 0; i < leaves.length; i++) {
      const leaf = leaves[i]!;
      const browserTabs = leaf.tabs.filter((t) => Boolean(t.browser));
      if (browserTabs.length === 0) continue;

      // Determine which session in this pane or the pane immediately to its left owned these browser tabs
      const samePaneSessionTab = leaf.tabs.find((t) => Boolean(t.session)) ?? leaf.tabs.find((t) => !isAuxiliaryTab(t));
      const leftNeighborLeaf = i > 0 ? leaves[i - 1] : undefined;
      const leftNeighborTab = leftNeighborLeaf ? getActiveTab(leftNeighborLeaf) : undefined;

      for (const bt of browserTabs) {
        const ownerKey =
          bt.browser?.callerKey ||
          browserOwnerKeyForTab(samePaneSessionTab) ||
          browserOwnerKeyForTab(leftNeighborTab) ||
          fallbackOwnerKey;
        if (ownerKey) {
          appendToOwner(
            ownerKey,
            { id: bt.id, browser: { ...bt.browser!, wcId: undefined } },
            leaf.activeTabId === bt.id,
          );
        }
      }

      const remainingTabs = leaf.tabs.filter((t) => !t.browser);
      if (remainingTabs.length > 0) {
        const nextActive = remainingTabs.some((t) => t.id === leaf.activeTabId)
          ? leaf.activeTabId
          : remainingTabs[0]!.id;
        nextRoot = modifyLeaf(nextRoot, leaf.id, (l) => ({ ...l, tabs: remainingTabs, activeTabId: nextActive }));
      } else if (collectLeaves(nextRoot).length > 1) {
        nextRoot = closePaneNode(nextRoot, leaf.id).root;
      } else {
        const fresh = createDraftTab();
        nextRoot = modifyLeaf(nextRoot, leaf.id, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id }));
      }
    }

    return makeWorkbenchGroup({
      id: g.id,
      name: g.name,
      root: nextRoot,
      focusedPaneId: g.focusedPaneId,
      lastDefaults: g.lastDefaults,
    });
  });

  return { groups: cleanedGroups, sessionBrowsers };
}

function stripEphemeralWebviewIds(node: SplitNode): SplitNode {
  if (node.kind === 'leaf') {
    return {
      ...node,
      tabs: node.tabs.map((t) =>
        t.browser && t.browser.wcId !== undefined
          ? { ...t, browser: { ...t.browser, wcId: undefined } }
          : t,
      ),
    };
  }
  return {
    ...node,
    first: stripEphemeralWebviewIds(node.first),
    second: stripEphemeralWebviewIds(node.second),
  };
}

function makeWorkbenchGroup(opts?: {
  id?: string;
  name?: string;
  root?: SplitNode;
  focusedPaneId?: string;
  lastDefaults?: GroupSessionSeed;
}): WorkbenchGroup {
  const root = opts?.root ? stripEphemeralWebviewIds(opts.root) : createLeaf();
  const leaves = collectLeaves(root);
  const safeRoot = leaves.length > 0 ? root : createLeaf();
  const safeLeaves = collectLeaves(safeRoot);
  const focusedPaneId =
    opts?.focusedPaneId && safeLeaves.some((l) => l.id === opts.focusedPaneId)
      ? opts.focusedPaneId
      : safeLeaves[0]!.id;
  const lastChatPaneId = safeLeaves.find((l) => !isAuxiliaryTab(getActiveTab(l)))?.id ?? focusedPaneId;
  return {
    id: opts?.id ?? makeId('grp'),
    name: opts?.name?.trim() || 'Group 1',
    root: safeRoot,
    focusedPaneId,
    lastChatPaneId,
    zoomedPaneId: null,
    ...(opts?.lastDefaults ? { lastDefaults: opts.lastDefaults } : {}),
  };
}

function nextDefaultGroupName(existing: WorkbenchGroup[]): string {
  const used = new Set(existing.map((g) => g.name.trim()));
  for (let n = 1; n <= existing.length + 2; n++) {
    const candidate = `Group ${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `Group ${existing.length + 1}`;
}

function removeSessionFromRoot(root: SplitNode, ref: SessionRef): { root: SplitNode; focusedPaneId: string } {
  let cur = root;
  for (const leaf of collectLeaves(cur)) {
    if (!leaf.tabs.some((t) => sameRef(t.session, ref))) continue;
    const rem = leaf.tabs.filter((t) => !sameRef(t.session, ref));
    if (rem.length > 0) {
      const nextActive = rem.some((t) => t.id === leaf.activeTabId) ? leaf.activeTabId : rem[rem.length - 1]!.id;
      cur = modifyLeaf(cur, leaf.id, (l) => ({ ...l, tabs: rem, activeTabId: nextActive }));
    } else if (collectLeaves(cur).length > 1) {
      cur = closePaneNode(cur, leaf.id).root;
    } else {
      const fresh = createDraftTab();
      cur = modifyLeaf(cur, leaf.id, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id }));
    }
  }
  const leaves = collectLeaves(cur);
  return { root: cur, focusedPaneId: leaves[0]!.id };
}

function loadSavedWorkbench(): {
  groups: WorkbenchGroup[];
  activeGroupId: string;
  sessionBrowsers: Record<string, SessionBrowserDock>;
} {
  try {
    if (typeof localStorage !== 'undefined') {
      const rawV2 = localStorage.getItem(STORAGE_KEY_V2);
      if (rawV2) {
        const parsed = JSON.parse(rawV2) as SavedWorkbenchV2;
        if (Array.isArray(parsed.groups) && parsed.groups.length > 0) {
          const rawGroups = parsed.groups
            .filter((g) => g && g.root && collectLeaves(g.root).length > 0)
            .map((g, i) =>
              makeWorkbenchGroup({
                id: g.id,
                name: g.name || `Group ${i + 1}`,
                root: g.root,
                focusedPaneId: g.focusedPaneId,
                lastDefaults: g.lastDefaults,
              }),
            );
          if (rawGroups.length > 0) {
            const migrated = absorbLegacyDetachedBrowserTabs(
              rawGroups,
              stripEphemeralSessionBrowsers(parsed.sessionBrowsers),
            );
            const activeGroupId = migrated.groups.some((g) => g.id === parsed.activeGroupId)
              ? parsed.activeGroupId
              : migrated.groups[0]!.id;
            return { groups: migrated.groups, activeGroupId, sessionBrowsers: migrated.sessionBrowsers };
          }
        }
      }

      // Seamless v1 -> v2 migration: wrap existing split-pane tree into `Group 1`!
      const rawV1 = localStorage.getItem(LEGACY_STORAGE_KEY_V1);
      if (rawV1) {
        const v1 = JSON.parse(rawV1) as { root: SplitNode; focusedPaneId: string };
        if (v1 && v1.root && collectLeaves(v1.root).length > 0) {
          const g1 = makeWorkbenchGroup({ name: 'Group 1', root: v1.root, focusedPaneId: v1.focusedPaneId });
          const migrated = absorbLegacyDetachedBrowserTabs([g1], {});
          return {
            groups: migrated.groups,
            activeGroupId: migrated.groups[0]!.id,
            sessionBrowsers: migrated.sessionBrowsers,
          };
        }
      }
    }
  } catch {
    // Fallback
  }
  const g1 = makeWorkbenchGroup({ name: 'Group 1' });
  return { groups: [g1], activeGroupId: g1.id, sessionBrowsers: {} };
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
function scheduleSaveWorkbench(
  groups: WorkbenchGroup[],
  activeGroupId: string,
  sessionBrowsers: Record<string, SessionBrowserDock>,
): void {
  if (typeof localStorage === 'undefined') return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const payload: SavedWorkbenchV2 = {
        groups: groups.map((g) => ({
          id: g.id,
          name: g.name,
          root: g.root,
          focusedPaneId: g.focusedPaneId,
          ...(g.lastDefaults ? { lastDefaults: g.lastDefaults } : {}),
        })),
        activeGroupId,
        sessionBrowsers: stripEphemeralSessionBrowsers(sessionBrowsers),
      };
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(payload));
    } catch {
      // Ignore quota errors
    }
  }, 150);
}

export interface WorkbenchState {
  /** Top-level Workspace Groups — each Group owns its own batch of sessions arranged freely as split panels & tabs. */
  groups: WorkbenchGroup[];
  activeGroupId: string;
  /**
   * Session-bound embedded browser docks keyed by `refKey(session)` (`"${workerId}/${sessionId}"`)
   * or `draftBrowserKey(tabId)` (`"draft:${tabId}"`).
   * Each session's browser lives directly inside that session's own pane (resizable & collapsible) and moves with it everywhere!
   */
  sessionBrowsers: Record<string, SessionBrowserDock>;

  /** Active Group's live mirrors (all panel/tab operations act within the active Group). */
  root: SplitNode;
  focusedPaneId: string;
  lastChatPaneId: string | null;
  flash: { paneId: string; seq: number } | null;
  zoomedPaneId: string | null;
  sidebarOpen: boolean;

  setSidebarOpen(open: boolean): void;
  toggleSidebar(): void;

  // --- Workspace Group operations ---
  createGroup(opts?: { name?: string; initialSession?: SessionRef; activate?: boolean }): string;
  selectGroup(groupId: string): void;
  selectGroupByIndex(index: number): void;
  renameGroup(groupId: string, name: string): void;
  updateGroupDefaults(groupId: string, patch: Partial<GroupSessionSeed>): void;
  closeGroup(groupId: string): void;
  closeOtherGroups(keepGroupId: string): void;
  reorderGroups(fromIndex: number, toIndex: number): void;
  openSessionInNewGroup(ref: SessionRef, opts?: { moveFromCurrent?: boolean; name?: string }): string;
  moveSessionToGroup(
    ref: SessionRef,
    destGroupId: string,
    opts?: { split?: SplitDirection; removeFromOthers?: boolean; activateGroup?: boolean },
  ): void;
  moveTabToGroup(srcGroupId: string, srcPaneId: string, tabId: string, destGroupId: string): void;
  tileActiveGroupTabs(): void;

  // --- Panel & Tab operations inside the active Group ---
  focusPane(paneId: string): void;
  selectTab(paneId: string, tabId: string): void;
  addDraftTab(paneId?: string, prefill?: DraftPrefill): void;
  openNewSessionDraft(opts?: { workerId?: string; projectId?: string; inNewSplit?: boolean }): void;
  openSession(
    ref: SessionRef,
    opts?: {
      split?: SplitDirection;
      targetPaneId?: string;
      newTab?: boolean;
      replaceActive?: boolean;
      moveFromOtherPanes?: boolean;
    },
  ): void;
  moveTabToPane(srcPaneId: string, tabId: string, destPaneId: string): void;
  openBrowser(
    url?: string,
    opts?: {
      split?: SplitDirection;
      targetPaneId?: string;
      reuseExisting?: boolean;
      dockInAuxiliary?: boolean;
      workerId?: string;
      preserveFocus?: boolean;
      ifNotOpen?: boolean;
      caller?: SessionRef;
    },
  ): void;
  /**
   * Ensure a `BrowserPane` tab exists IMMEDIATELY to the right of `caller`'s own split pane!
   * Returns `{ tabId, existingWcId }` so Electron's `DesktopBrowserBridge` can reuse an already-mounted
   * right-hand `<webview>` or await the newly split right-hand `<webview>`.
   */
  ensureBrowserForCaller(opts: {
    url?: string;
    newTab?: boolean;
    caller?: SessionRef;
    selectTabId?: number;
  }): { tabId: string; existingWcId?: number };
  selectBrowserTabByIndex(zeroBasedIndex: number, caller?: SessionRef): void;
  updateBrowserTab(tabId: string, patch: Partial<BrowserTabState>): void;
  toggleSessionBrowser(ownerKey: string, url?: string): void;
  setSessionBrowserCollapsed(ownerKey: string, collapsed: boolean): void;
  selectSessionBrowserTab(ownerKey: string, tabId: string): void;
  addSessionBrowserTab(ownerKey: string, url?: string, workerId?: string): string;
  closeSessionBrowserTab(ownerKey: string, tabId: string): void;
  closeAllSessionBrowserTabs(ownerKey: string): void;
  setSessionBrowserRatio(ownerKey: string, ratio: number): void;
  openFileViewer(target: FileViewerTarget, opts?: { split?: SplitDirection; targetPaneId?: string }): void;
  openDesignCanvas(target: SessionRef, opts?: { split?: SplitDirection; targetPaneId?: string; preserveFocus?: boolean }): void;
  openSimulator(udid?: string, opts?: { split?: SplitDirection; targetPaneId?: string; reuseExisting?: boolean }): void;
  updateSimulatorTab(tabId: string, patch: Partial<SimulatorTabState>): void;
  replaceTabWithSession(paneId: string, tabId: string, ref: SessionRef): void;
  closeTab(paneId?: string, tabId?: string): boolean;
  closeOtherTabs(paneId: string, keepTabId: string): void;
  closeTabsToLeft(paneId: string, tabId: string): void;
  closeTabsToRight(paneId: string, tabId: string): void;
  closeAllTabs(paneId?: string): void;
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
const initialActiveGroup =
  initialWb.groups.find((g) => g.id === initialWb.activeGroupId) ?? initialWb.groups[0]!;
let flashSeq = 0;

function computeLastChatPaneId(root: SplitNode, focusedPaneId: string, prev: string | null): string | null {
  const focusedLeaf = findLeaf(root, focusedPaneId);
  if (focusedLeaf && !isAuxiliaryTab(getActiveTab(focusedLeaf))) return focusedLeaf.id;
  if (prev) {
    const prevLeaf = findLeaf(root, prev);
    if (prevLeaf && !isAuxiliaryTab(getActiveTab(prevLeaf))) return prev;
  }
  return collectLeaves(root).find((l) => !isAuxiliaryTab(getActiveTab(l)))?.id ?? null;
}

function collectOpenOwnerKeys(groups: WorkbenchGroup[]): Set<string> {
  const keys = new Set<string>();
  for (const g of groups) {
    for (const l of collectLeaves(g.root)) {
      for (const t of l.tabs) {
        const k = browserOwnerKeyForTab(t);
        if (k) keys.add(k);
      }
    }
  }
  return keys;
}

function pruneClosedBrowsers(
  prevGroups: WorkbenchGroup[],
  nextGroups: WorkbenchGroup[],
  browsers: Record<string, SessionBrowserDock>,
): Record<string, SessionBrowserDock> {
  const prevOpen = collectOpenOwnerKeys(prevGroups);
  const nextOpen = collectOpenOwnerKeys(nextGroups);
  let changed = false;
  const next: Record<string, SessionBrowserDock> = {};
  for (const [k, dock] of Object.entries(browsers)) {
    // Only prune an ownerKey that WAS open in `prevGroups` and was explicitly closed out of ALL `nextGroups`
    // (preserves background sessions not yet opened in a tab while cleaning up closed tabs/groups).
    if (prevOpen.has(k) && !nextOpen.has(k)) {
      changed = true;
      continue;
    }
    next[k] = dock;
  }
  return changed ? next : browsers;
}

export const useWorkbench = create<WorkbenchState>((set, get) => {
  const commit = (root: SplitNode, focusedPaneId: string, extra?: Partial<WorkbenchState>) => {
    const st = get();
    const lastChatPaneId = computeLastChatPaneId(root, focusedPaneId, st.lastChatPaneId);
    const zoomedPaneId = extra && 'zoomedPaneId' in extra ? (extra.zoomedPaneId ?? null) : st.zoomedPaneId;

    let groups = st.groups;
    let activeGroupId = st.activeGroupId;
    if (!groups || groups.length === 0 || !groups.some((g) => g.id === activeGroupId)) {
      const g = makeWorkbenchGroup({ id: activeGroupId || undefined, name: 'Group 1', root, focusedPaneId });
      groups = [g];
      activeGroupId = g.id;
    } else {
      groups = groups.map((g) =>
        g.id === activeGroupId
          ? { ...g, root, focusedPaneId, lastChatPaneId, zoomedPaneId }
          : g,
      );
    }

    const baseBrowsers = extra?.sessionBrowsers ?? st.sessionBrowsers;
    const sessionBrowsers = pruneClosedBrowsers(st.groups, groups, baseBrowsers);
    scheduleSaveWorkbench(groups, activeGroupId, sessionBrowsers);
    set({ groups, activeGroupId, root, focusedPaneId, lastChatPaneId, zoomedPaneId, ...extra, sessionBrowsers });
  };

  const commitGroups = (groups: WorkbenchGroup[], activeGroupId: string, extra?: Partial<WorkbenchState>) => {
    const st = get();
    const active = groups.find((g) => g.id === activeGroupId) ?? groups[0]!;
    const baseBrowsers = extra?.sessionBrowsers ?? st.sessionBrowsers;
    const sessionBrowsers = pruneClosedBrowsers(st.groups, groups, baseBrowsers);
    scheduleSaveWorkbench(groups, active.id, sessionBrowsers);
    set({
      groups,
      activeGroupId: active.id,
      root: active.root,
      focusedPaneId: active.focusedPaneId,
      lastChatPaneId: active.lastChatPaneId,
      zoomedPaneId: active.zoomedPaneId,
      ...extra,
      sessionBrowsers,
    });
  };

  const commitBrowsers = (sessionBrowsers: Record<string, SessionBrowserDock>) => {
    const st = get();
    scheduleSaveWorkbench(st.groups, st.activeGroupId, sessionBrowsers);
    set({ sessionBrowsers });
  };

  return {
    groups: initialWb.groups,
    activeGroupId: initialActiveGroup.id,
    sessionBrowsers: initialWb.sessionBrowsers,
    root: initialActiveGroup.root,
    focusedPaneId: initialActiveGroup.focusedPaneId,
    lastChatPaneId: initialActiveGroup.lastChatPaneId,
    flash: null,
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

    // ---------------- Workspace Group Operations ----------------

    createGroup(opts) {
      const st = get();
      const leaf = createLeaf({ session: opts?.initialSession ?? null });
      const group = makeWorkbenchGroup({
        name: opts?.name?.trim() || nextDefaultGroupName(st.groups),
        root: leaf,
        focusedPaneId: leaf.id,
      });
      const nextGroups = [...st.groups, group];
      const nextActive = opts?.activate === false ? st.activeGroupId : group.id;
      commitGroups(nextGroups, nextActive);
      return group.id;
    },

    selectGroup(groupId) {
      const st = get();
      if (st.activeGroupId === groupId || !st.groups.some((g) => g.id === groupId)) return;
      commitGroups(st.groups, groupId, { flash: null });
    },

    selectGroupByIndex(index) {
      const st = get();
      if (index < 0 || index >= st.groups.length) return;
      const target = st.groups[index];
      if (target) get().selectGroup(target.id);
    },

    renameGroup(groupId, name) {
      const clean = name.trim();
      if (!clean) return;
      const st = get();
      const nextGroups = st.groups.map((g) => (g.id === groupId ? { ...g, name: clean } : g));
      commitGroups(nextGroups, st.activeGroupId);
    },

    updateGroupDefaults(groupId, patch) {
      const st = get();
      if (!st.groups.some((g) => g.id === groupId)) return;
      const now = new Date().toISOString();
      const nextGroups = st.groups.map((g) =>
        g.id === groupId
          ? {
              ...g,
              lastDefaults: {
                ...g.lastDefaults,
                ...patch,
                updatedAt: patch.updatedAt ?? now,
              },
            }
          : g,
      );
      commitGroups(nextGroups, st.activeGroupId);
    },

    closeGroup(groupId) {
      const st = get();
      const idx = st.groups.findIndex((g) => g.id === groupId);
      if (idx < 0) return;
      if (st.groups.length <= 1) {
        const fresh = makeWorkbenchGroup({ id: st.groups[0]!.id, name: st.groups[0]!.name });
        commitGroups([fresh], fresh.id);
        return;
      }
      const rem = st.groups.filter((g) => g.id !== groupId);
      const nextActive =
        st.activeGroupId === groupId ? rem[Math.min(idx, rem.length - 1)]!.id : st.activeGroupId;
      commitGroups(rem, nextActive);
    },

    closeOtherGroups(keepGroupId) {
      const st = get();
      const kept = st.groups.find((g) => g.id === keepGroupId);
      if (!kept) return;
      commitGroups([kept], kept.id);
    },

    reorderGroups(fromIndex, toIndex) {
      const st = get();
      if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= st.groups.length) return;
      const list = [...st.groups];
      const [moved] = list.splice(fromIndex, 1);
      const clamped = Math.max(0, Math.min(list.length, toIndex));
      list.splice(clamped, 0, moved!);
      commitGroups(list, st.activeGroupId);
    },

    openSessionInNewGroup(ref, opts) {
      const st = get();
      let baseGroups = st.groups;
      if (opts?.moveFromCurrent) {
        baseGroups = baseGroups.map((g) => {
          const cleaned = removeSessionFromRoot(g.root, ref);
          const validFocus = findLeaf(cleaned.root, g.focusedPaneId) ? g.focusedPaneId : cleaned.focusedPaneId;
          return {
            ...g,
            root: cleaned.root,
            focusedPaneId: validFocus,
            lastChatPaneId: computeLastChatPaneId(cleaned.root, validFocus, g.lastChatPaneId),
          };
        });
      }
      const leaf = createLeaf({ session: ref });
      const group = makeWorkbenchGroup({
        name: opts?.name?.trim() || nextDefaultGroupName(baseGroups),
        root: leaf,
        focusedPaneId: leaf.id,
      });
      commitGroups([...baseGroups, group], group.id);
      return group.id;
    },

    moveSessionToGroup(ref, destGroupId, opts) {
      const st = get();
      if (!st.groups.some((g) => g.id === destGroupId)) return;
      const removeOthers = opts?.removeFromOthers !== false;

      const nextGroups = st.groups.map((g) => {
        if (g.id !== destGroupId) {
          if (!removeOthers) return g;
          const cleaned = removeSessionFromRoot(g.root, ref);
          const validFocus = findLeaf(cleaned.root, g.focusedPaneId) ? g.focusedPaneId : cleaned.focusedPaneId;
          return {
            ...g,
            root: cleaned.root,
            focusedPaneId: validFocus,
            lastChatPaneId: computeLastChatPaneId(cleaned.root, validFocus, g.lastChatPaneId),
          };
        }

        // Insert into `destGroupId`
        const target = resolveChatTargetLeaf(g.root, g.focusedPaneId, g.lastChatPaneId);
        if (opts?.split) {
          const newLeaf = createLeaf({ session: ref });
          const nextRoot = splitPaneNode(g.root, target.id, opts.split, newLeaf);
          return {
            ...g,
            root: nextRoot,
            focusedPaneId: newLeaf.id,
            lastChatPaneId: newLeaf.id,
            zoomedPaneId: null,
          };
        }

        // Already exists inside `destGroupId`? Just focus that panel & activate that tab!
        for (const leaf of collectLeaves(g.root)) {
          const hit = leaf.tabs.find((t) => sameRef(t.session, ref));
          if (hit) {
            const nextRoot = modifyLeaf(g.root, leaf.id, (l) => ({ ...l, activeTabId: hit.id }));
            return {
              ...g,
              root: nextRoot,
              focusedPaneId: leaf.id,
              lastChatPaneId: leaf.id,
            };
          }
        }

        const tab = createSessionTab(ref);
        const nextRoot = modifyLeaf(g.root, target.id, (l) => insertTabsIntoLeaf(l, [tab]));
        return {
          ...g,
          root: nextRoot,
          focusedPaneId: target.id,
          lastChatPaneId: target.id,
        };
      });

      const nextActive = opts?.activateGroup === false ? st.activeGroupId : destGroupId;
      commitGroups(nextGroups, nextActive);
    },

    moveTabToGroup(srcGroupId, srcPaneId, tabId, destGroupId) {
      if (srcGroupId === destGroupId) return;
      const st = get();
      const srcGroup = st.groups.find((g) => g.id === srcGroupId);
      const destGroup = st.groups.find((g) => g.id === destGroupId);
      if (!srcGroup || !destGroup) return;
      const srcLeaf = findLeaf(srcGroup.root, srcPaneId);
      const srcIdx = srcLeaf?.tabs.findIndex((t) => t.id === tabId) ?? -1;
      if (!srcLeaf || srcIdx < 0) return;
      const movingTab = srcLeaf.tabs[srcIdx]!;

      const nextGroups = st.groups.map((g) => {
        if (g.id === srcGroupId) {
          let nextRoot = g.root;
          let nextFocus = g.focusedPaneId;
          if (srcLeaf.tabs.length > 1) {
            const rem = srcLeaf.tabs.filter((t) => t.id !== tabId);
            const nextActive =
              srcLeaf.activeTabId === tabId ? rem[Math.min(srcIdx, rem.length - 1)]!.id : srcLeaf.activeTabId;
            nextRoot = modifyLeaf(g.root, srcPaneId, (l) => ({ ...l, tabs: rem, activeTabId: nextActive }));
          } else if (collectLeaves(g.root).length > 1) {
            const closed = closePaneNode(g.root, srcPaneId);
            nextRoot = closed.root;
            if (nextFocus === srcPaneId) nextFocus = closed.nextFocusId;
          } else {
            const fresh = createDraftTab();
            nextRoot = modifyLeaf(g.root, srcPaneId, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id }));
          }
          return {
            ...g,
            root: nextRoot,
            focusedPaneId: nextFocus,
            lastChatPaneId: computeLastChatPaneId(nextRoot, nextFocus, g.lastChatPaneId),
          };
        }
        if (g.id === destGroupId) {
          const target = resolveChatTargetLeaf(g.root, g.focusedPaneId, g.lastChatPaneId);
          const nextRoot = modifyLeaf(g.root, target.id, (l) => insertTabsIntoLeaf(l, [movingTab]));
          return {
            ...g,
            root: nextRoot,
            focusedPaneId: target.id,
            lastChatPaneId: isAuxiliaryTab(movingTab) ? g.lastChatPaneId : target.id,
          };
        }
        return g;
      });

      commitGroups(nextGroups, destGroupId);
    },

    tileActiveGroupTabs() {
      const st = get();
      const res = tileGroupTabsNode(st.root);
      commit(res.root, res.focusedPaneId, { zoomedPaneId: null });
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
        flashSeq += 1;
        commit(next, newLeaf.id, { zoomedPaneId: null, flash: { paneId: newLeaf.id, seq: flashSeq } });
        return;
      }

      const target = resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
      const active = getActiveTab(target);
      if (active.session === null && !isAuxiliaryTab(active)) {
        // Reuse existing draft tab and update its prefill
        const next = modifyLeaf(st.root, target.id, (l) => ({
          ...l,
          tabs: l.tabs.map((t) => (t.id === active.id ? { ...t, prefill } : t)),
        }));
        flashSeq += 1;
        commit(next, target.id, { flash: { paneId: target.id, seq: flashSeq } });
      } else {
        get().addDraftTab(target.id, prefill);
      }
    },

    openSession(ref, opts) {
      const st = get();
      if (opts?.split) {
        const baseId = opts.targetPaneId ?? st.focusedPaneId;
        const newLeaf = createLeaf({ session: ref });
        const next = splitPaneNode(st.root, baseId, opts.split, newLeaf);
        flashSeq += 1;
        commit(next, newLeaf.id, { zoomedPaneId: null, flash: { paneId: newLeaf.id, seq: flashSeq } });
        return;
      }

      // 1) If this session is ALREADY open anywhere (in any panel/tab of the active Group, OR in another Workspace Group),
      //    jump straight to that Group + panel + tab instead of overwriting or duplicating!
      if (!opts?.targetPaneId && !opts?.replaceActive && !opts?.moveFromOtherPanes) {
        for (const leaf of collectLeaves(st.root)) {
          const hit = leaf.tabs.find((t) => sameRef(t.session, ref));
          if (hit) {
            const next = modifyLeaf(st.root, leaf.id, (l) => ({ ...l, activeTabId: hit.id }));
            flashSeq += 1;
            commit(next, leaf.id, { flash: { paneId: leaf.id, seq: flashSeq } });
            return;
          }
        }
        for (const grp of st.groups) {
          if (grp.id === st.activeGroupId) continue;
          for (const leaf of collectLeaves(grp.root)) {
            const hit = leaf.tabs.find((t) => sameRef(t.session, ref));
            if (hit) {
              const nextRoot = modifyLeaf(grp.root, leaf.id, (l) => ({ ...l, activeTabId: hit.id }));
              const nextGroups = st.groups.map((g) =>
                g.id === grp.id
                  ? {
                      ...g,
                      root: nextRoot,
                      focusedPaneId: leaf.id,
                      lastChatPaneId: leaf.id,
                    }
                  : g,
              );
              flashSeq += 1;
              commitGroups(nextGroups, grp.id, { flash: { paneId: leaf.id, seq: flashSeq } });
              return;
            }
          }
        }
      }

      // 2) Always land in the predictable target chat pane (never hijack an open Built-in Browser split pane,
      //    and never teleport to some random pane just because a stale hidden tab was left there earlier!).
      const targetLeaf =
        opts?.targetPaneId && findLeaf(st.root, opts.targetPaneId)
          ? findLeaf(st.root, opts.targetPaneId)!
          : resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);

      // Clean up duplicates of `ref` in OTHER panes:
      // - When `moveFromOtherPanes` is true (user explicitly chose to put/move this session into `targetLeaf`),
      //   remove it from any other pane (even if it was that other pane's active/sole tab — collapsing that empty pane!).
      // - Otherwise, clean up only hidden inactive duplicates in other multi-tab panes.
      let cleanedRoot = st.root;
      for (const other of collectLeaves(cleanedRoot)) {
        if (other.id === targetLeaf.id) continue;
        const hasHit = other.tabs.some((t) => sameRef(t.session, ref));
        if (!hasHit) continue;

        if (opts?.moveFromOtherPanes) {
          const rem = other.tabs.filter((t) => !sameRef(t.session, ref));
          if (rem.length > 0) {
            const nextActive = rem.some((t) => t.id === other.activeTabId) ? other.activeTabId : rem[rem.length - 1]!.id;
            cleanedRoot = modifyLeaf(cleanedRoot, other.id, (l) => ({ ...l, tabs: rem, activeTabId: nextActive }));
          } else if (collectLeaves(cleanedRoot).length > 1) {
            cleanedRoot = closePaneNode(cleanedRoot, other.id).root;
          } else {
            const fresh = createDraftTab();
            cleanedRoot = modifyLeaf(cleanedRoot, other.id, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id }));
          }
          continue;
        }

        if (other.tabs.length <= 1) continue;
        const activeOther = getActiveTab(other);
        if (sameRef(activeOther.session, ref)) continue;
        cleanedRoot = modifyLeaf(cleanedRoot, other.id, (l) => ({
          ...l,
          tabs: l.tabs.filter((t) => !sameRef(t.session, ref)),
        }));
      }

      const freshTarget = findLeaf(cleanedRoot, targetLeaf.id) ?? targetLeaf;
      const existingInTarget = freshTarget.tabs.find((t) => sameRef(t.session, ref));
      if (existingInTarget) {
        const next = modifyLeaf(cleanedRoot, freshTarget.id, (l) => ({
          ...l,
          activeTabId: existingInTarget.id,
        }));
        flashSeq += 1;
        commit(next, freshTarget.id, { flash: { paneId: freshTarget.id, seq: flashSeq } });
        return;
      }

      const active = getActiveTab(freshTarget);
      const isBlankDraft = active.session === null && !isAuxiliaryTab(active);
      const shouldReplace = Boolean(opts?.replaceActive) || (isBlankDraft && !opts?.newTab);

      if (shouldReplace && !isAuxiliaryTab(active)) {
        const next = modifyLeaf(cleanedRoot, freshTarget.id, (l) => ({
          ...l,
          tabs: l.tabs.map((t) => (t.id === active.id ? { id: t.id, session: ref } : t)),
          activeTabId: active.id,
        }));
        flashSeq += 1;
        commit(next, freshTarget.id, { flash: { paneId: freshTarget.id, seq: flashSeq } });
        return;
      }

      const tab = createSessionTab(ref);
      const next = modifyLeaf(cleanedRoot, freshTarget.id, (l) => insertTabsIntoLeaf(l, [tab]));
      flashSeq += 1;
      commit(next, freshTarget.id, { flash: { paneId: freshTarget.id, seq: flashSeq } });
    },

    openBrowser(url = 'http://localhost:5173', opts) {
      const st = get();
      const cleanUrl = url.trim() || 'about:blank';
      const targetWorkerId = opts?.workerId;

      // Resolve the exact session / draft owning this browser so it ALWAYS embeds inside its own pane (zero loose external panes!)
      let ownerKey: string | null = opts?.caller ? refKey(opts.caller) : null;
      if (!ownerKey) {
        const ownerLeaf =
          opts?.targetPaneId && findLeaf(st.root, opts.targetPaneId)
            ? findLeaf(st.root, opts.targetPaneId)!
            : resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
        const activeInLeaf = getActiveTab(ownerLeaf);
        ownerKey =
          browserOwnerKeyForTab(activeInLeaf) ??
          browserOwnerKeyForTab(
            collectLeaves(st.root)
              .flatMap((l) => l.tabs)
              .find((t) => Boolean(t.session) || !isAuxiliaryTab(t)),
          ) ??
          draftBrowserKey(activeInLeaf.id);
      }

      const curDock = st.sessionBrowsers[ownerKey];
      const callerKey = !ownerKey.startsWith('draft:') ? ownerKey : undefined;

      if (curDock && curDock.tabs.length > 0 && opts?.reuseExisting) {
        const hit = curDock.tabs.find((t) => {
          if (!t.browser.url || t.browser.url === 'about:blank') return true;
          if (targetWorkerId) return t.browser.workerId === targetWorkerId;
          return !t.browser.workerId;
        });
        if (hit) {
          const alreadyLoaded = Boolean(hit.browser.url && hit.browser.url !== 'about:blank');
          if (opts?.ifNotOpen && alreadyLoaded && (!targetWorkerId || hit.browser.workerId === targetWorkerId)) {
            if (curDock.activeTabId === hit.id && !curDock.collapsed) return;
            commitBrowsers({
              ...st.sessionBrowsers,
              [ownerKey]: {
                ...curDock,
                activeTabId: hit.id,
                collapsed: false,
              },
            });
            return;
          }
          commitBrowsers({
            ...st.sessionBrowsers,
            [ownerKey]: {
              ...curDock,
              collapsed: false,
              activeTabId: hit.id,
              tabs: curDock.tabs.map((t) =>
                t.id === hit.id
                  ? {
                      ...t,
                      browser: {
                        ...t.browser,
                        url: cleanUrl,
                        ...(callerKey ? { callerKey } : {}),
                        ...(targetWorkerId ? { workerId: targetWorkerId } : { workerId: undefined }),
                      },
                    }
                  : t,
              ),
            },
          });
          return;
        }
      }

      const newTab: EmbeddedBrowserTab = {
        id: makeId('btab'),
        browser: {
          url: cleanUrl,
          ...(targetWorkerId ? { workerId: targetWorkerId } : {}),
          ...(callerKey ? { callerKey } : {}),
        },
      };
      const nextDock: SessionBrowserDock = curDock
        ? {
            ...curDock,
            tabs: [...curDock.tabs, newTab],
            activeTabId: newTab.id,
            collapsed: false,
          }
        : {
            tabs: [newTab],
            activeTabId: newTab.id,
            collapsed: false,
            ratio: 0.5,
          };
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: nextDock,
      });
    },

    ensureBrowserForCaller(opts) {
      const st = get();
      const cleanUrl = (opts.url ?? '').trim() || 'about:blank';
      let ownerKey: string | null = opts.caller ? refKey(opts.caller) : null;
      if (!ownerKey) {
        const targetChat = resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
        ownerKey = browserOwnerKeyForTab(getActiveTab(targetChat)) ?? draftBrowserKey(getActiveTab(targetChat).id);
      }
      const callerKey = !ownerKey.startsWith('draft:') ? ownerKey : undefined;
      const curDock = st.sessionBrowsers[ownerKey];

      if (curDock && curDock.tabs.length > 0 && !opts.newTab) {
        let hit: EmbeddedBrowserTab | undefined;
        if (typeof opts.selectTabId === 'number') {
          hit =
            curDock.tabs.find((t) => t.browser.wcId === opts.selectTabId) ??
            (opts.selectTabId >= 1 && opts.selectTabId <= curDock.tabs.length
              ? curDock.tabs[opts.selectTabId - 1]
              : undefined);
        } else {
          hit = curDock.tabs.find((t) => t.id === curDock.activeTabId) ?? curDock.tabs[0];
        }

        if (hit) {
          const existingWcId = hit.browser.wcId;
          // If the user explicitly collapsed this session's browser drawer while `existingWcId` is already mounted,
          // let background Agent operations continue without forcing the drawer open (unless `selectTabId` was requested or first mount).
          const nextCollapsed =
            typeof opts.selectTabId === 'number' || !existingWcId ? false : curDock.collapsed;
          commitBrowsers({
            ...st.sessionBrowsers,
            [ownerKey]: {
              ...curDock,
              collapsed: nextCollapsed,
              activeTabId: hit.id,
              tabs: curDock.tabs.map((t) =>
                t.id === hit!.id
                  ? {
                      ...t,
                      browser: {
                        ...t.browser,
                        ...(callerKey ? { callerKey } : {}),
                        ...(!existingWcId && cleanUrl !== 'about:blank' ? { url: cleanUrl } : {}),
                      },
                    }
                  : t,
              ),
            },
          });
          return {
            tabId: hit.id,
            ...(typeof existingWcId === 'number' ? { existingWcId } : {}),
          };
        }
      }

      const newTab: EmbeddedBrowserTab = {
        id: makeId('btab'),
        browser: {
          url: cleanUrl,
          ...(callerKey ? { callerKey } : {}),
        },
      };
      const nextDock: SessionBrowserDock = curDock
        ? {
            ...curDock,
            tabs: [...curDock.tabs, newTab],
            activeTabId: newTab.id,
            collapsed: false,
          }
        : {
            tabs: [newTab],
            activeTabId: newTab.id,
            collapsed: false,
            ratio: 0.5,
          };
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: nextDock,
      });
      return { tabId: newTab.id };
    },

    selectBrowserTabByIndex(zeroBasedIndex, caller) {
      const st = get();
      const targetOwnerKey = caller
        ? refKey(caller)
        : browserOwnerKeyForTab(
            getActiveTab(resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId)),
          );
      if (targetOwnerKey && st.sessionBrowsers[targetOwnerKey]) {
        const dock = st.sessionBrowsers[targetOwnerKey]!;
        const target = dock.tabs[zeroBasedIndex];
        if (target && dock.activeTabId !== target.id) {
          commitBrowsers({
            ...st.sessionBrowsers,
            [targetOwnerKey]: { ...dock, activeTabId: target.id },
          });
        }
        return;
      }
      let seen = 0;
      for (const [ownerKey, dock] of Object.entries(st.sessionBrowsers)) {
        for (const tab of dock.tabs) {
          if (seen === zeroBasedIndex) {
            if (dock.activeTabId !== tab.id) {
              commitBrowsers({
                ...st.sessionBrowsers,
                [ownerKey]: { ...dock, activeTabId: tab.id },
              });
            }
            return;
          }
          seen += 1;
        }
      }
    },

    updateBrowserTab(tabId, patch) {
      const st = get();
      let dockChanged = false;
      const nextBrowsers: Record<string, SessionBrowserDock> = {};
      for (const [ownerKey, dock] of Object.entries(st.sessionBrowsers)) {
        if (!dock.tabs.some((t) => t.id === tabId)) {
          nextBrowsers[ownerKey] = dock;
          continue;
        }
        dockChanged = true;
        nextBrowsers[ownerKey] = {
          ...dock,
          tabs: dock.tabs.map((t) =>
            t.id === tabId ? { ...t, browser: { ...t.browser, ...patch } } : t,
          ),
        };
      }
      if (dockChanged) {
        commitBrowsers(nextBrowsers);
        return;
      }

      // Fallback for any legacy PaneTab.browser
      let anyChanged = false;
      const updateNode = (node: SplitNode): SplitNode => {
        if (node.kind === 'leaf') {
          if (!node.tabs.some((t) => t.id === tabId && t.browser)) return node;
          anyChanged = true;
          return {
            ...node,
            tabs: node.tabs.map((t) =>
              t.id === tabId && t.browser ? { ...t, browser: { ...t.browser, ...patch } } : t,
            ),
          };
        }
        const first = updateNode(node.first);
        const second = updateNode(node.second);
        return first === node.first && second === node.second ? node : { ...node, first, second };
      };
      const nextGroups = st.groups.map((g) => {
        const prevFlag = anyChanged;
        anyChanged = false;
        const nextRoot = updateNode(g.root);
        const thisChanged = anyChanged;
        anyChanged = prevFlag || thisChanged;
        return thisChanged ? { ...g, root: nextRoot } : g;
      });
      if (anyChanged) {
        commitGroups(nextGroups, st.activeGroupId);
      }
    },

    toggleSessionBrowser(ownerKey, url = 'about:blank') {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      if (!cur || cur.tabs.length === 0) {
        const callerKey = !ownerKey.startsWith('draft:') ? ownerKey : undefined;
        const tab: EmbeddedBrowserTab = {
          id: makeId('btab'),
          browser: { url, ...(callerKey ? { callerKey } : {}) },
        };
        commitBrowsers({
          ...st.sessionBrowsers,
          [ownerKey]: {
            tabs: [tab],
            activeTabId: tab.id,
            collapsed: false,
            ratio: 0.5,
          },
        });
        return;
      }
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: { ...cur, collapsed: !cur.collapsed },
      });
    },

    setSessionBrowserCollapsed(ownerKey, collapsed) {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      if (!cur || cur.collapsed === collapsed) return;
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: { ...cur, collapsed },
      });
    },

    selectSessionBrowserTab(ownerKey, tabId) {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      if (!cur || !cur.tabs.some((t) => t.id === tabId)) return;
      if (cur.activeTabId === tabId && !cur.collapsed) return;
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: { ...cur, activeTabId: tabId, collapsed: false },
      });
    },

    addSessionBrowserTab(ownerKey, url = 'about:blank', workerId) {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      const callerKey = !ownerKey.startsWith('draft:') ? ownerKey : undefined;
      const tab: EmbeddedBrowserTab = {
        id: makeId('btab'),
        browser: {
          url,
          ...(workerId ? { workerId } : {}),
          ...(callerKey ? { callerKey } : {}),
        },
      };
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: cur
          ? { ...cur, tabs: [...cur.tabs, tab], activeTabId: tab.id, collapsed: false }
          : { tabs: [tab], activeTabId: tab.id, collapsed: false, ratio: 0.5 },
      });
      return tab.id;
    },

    closeSessionBrowserTab(ownerKey, tabId) {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      if (!cur) return;
      const idx = cur.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return;
      const rem = cur.tabs.filter((t) => t.id !== tabId);
      const next = { ...st.sessionBrowsers };
      if (rem.length === 0) {
        delete next[ownerKey];
      } else {
        const nextActive =
          cur.activeTabId === tabId ? rem[Math.min(idx, rem.length - 1)]!.id : cur.activeTabId;
        next[ownerKey] = { ...cur, tabs: rem, activeTabId: nextActive };
      }
      commitBrowsers(next);
    },

    closeAllSessionBrowserTabs(ownerKey) {
      const st = get();
      if (!st.sessionBrowsers[ownerKey]) return;
      const next = { ...st.sessionBrowsers };
      delete next[ownerKey];
      commitBrowsers(next);
    },

    setSessionBrowserRatio(ownerKey, ratio) {
      const st = get();
      const cur = st.sessionBrowsers[ownerKey];
      if (!cur) return;
      const clamped = Math.max(0.25, Math.min(0.75, ratio));
      if (Math.abs(cur.ratio - clamped) < 0.001) return;
      commitBrowsers({
        ...st.sessionBrowsers,
        [ownerKey]: { ...cur, ratio: clamped },
      });
    },

    openFileViewer(target, opts) {
      const st = get();
      const wantedKey = fileViewerTargetKey(target);

      // 1) If this exact file/blob is already open in any tab of the active Group, activate & update its anchor/hash!
      for (const leaf of collectLeaves(st.root)) {
        const hit = leaf.tabs.find((t) => t.file && fileViewerTargetKey(t.file.target) === wantedKey);
        if (hit) {
          const next = modifyLeaf(st.root, leaf.id, (l) => ({
            ...l,
            tabs: l.tabs.map((t) => (t.id === hit.id ? { ...t, file: { target } } : t)),
            activeTabId: hit.id,
          }));
          commit(next, leaf.id, { zoomedPaneId: null });
          return;
        }
      }

      // 2) Explicit targetPaneId without split -> append tab directly into that pane
      if (opts?.targetPaneId && !opts.split && findLeaf(st.root, opts.targetPaneId)) {
        const tab = createFileViewerTab(target);
        const next = modifyLeaf(st.root, opts.targetPaneId, (l) => insertTabsIntoLeaf(l, [tab]));
        commit(next, opts.targetPaneId, { zoomedPaneId: null });
        return;
      }

      // 3) If a right-side auxiliary viewer panel already exists (holding Browser, Simulator, or other File previews),
      //    append this file as a new tab inside that shared right-side panel!
      const auxLeaf = findAuxiliaryLeaf(st.root);
      if (auxLeaf && !opts?.split) {
        const tab = createFileViewerTab(target);
        const next = modifyLeaf(st.root, auxLeaf.id, (l) => ({
          ...l,
          tabs: [...l.tabs, tab],
          activeTabId: tab.id,
        }));
        commit(next, auxLeaf.id, { zoomedPaneId: null });
        return;
      }

      // 4) Otherwise, split open a right-side viewer panel next to the chat pane!
      const baseLeaf =
        (opts?.targetPaneId ? findLeaf(st.root, opts.targetPaneId) : undefined) ??
        resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
      const tab = createFileViewerTab(target);
      const newLeaf = createLeaf({ tabs: [tab], activeTabId: tab.id });
      const next = splitPaneNode(st.root, baseLeaf.id, opts?.split ?? 'horizontal', newLeaf);
      commit(next, newLeaf.id, { zoomedPaneId: null });
    },

    openDesignCanvas(target, opts) {
      const st = get();

      // 1) Reuse existing Design Canvas tab for this session if already open in the active Group
      for (const leaf of collectLeaves(st.root)) {
        const hit = leaf.tabs.find((t) => t.design && sameRef(t.design.target, target));
        if (hit) {
          const next = modifyLeaf(st.root, leaf.id, (l) => ({
            ...l,
            activeTabId: hit.id,
          }));
          commit(next, opts?.preserveFocus ? st.focusedPaneId : leaf.id, { zoomedPaneId: null });
          return;
        }
      }

      // 2) Explicit targetPaneId without split -> append tab directly into that pane
      if (opts?.targetPaneId && !opts.split && findLeaf(st.root, opts.targetPaneId)) {
        const tab = createDesignTab(target);
        const next = modifyLeaf(st.root, opts.targetPaneId, (l) => insertTabsIntoLeaf(l, [tab]));
        commit(next, opts?.preserveFocus ? st.focusedPaneId : opts.targetPaneId, { zoomedPaneId: null });
        return;
      }

      // 3) Dock into existing right-side auxiliary viewer panel if present
      const auxLeaf = findAuxiliaryLeaf(st.root);
      if (auxLeaf) {
        const tab = createDesignTab(target);
        const next = modifyLeaf(st.root, auxLeaf.id, (l) => ({
          ...l,
          tabs: [...l.tabs, tab],
          activeTabId: tab.id,
        }));
        commit(next, opts?.preserveFocus ? st.focusedPaneId : auxLeaf.id, { zoomedPaneId: null });
        return;
      }

      // 4) Otherwise split open a right-side panel beside the session's chat pane
      const sessionLeaf = collectLeaves(st.root).find((l) => l.tabs.some((t) => sameRef(t.session, target)));
      const baseLeaf =
        (opts?.targetPaneId ? findLeaf(st.root, opts.targetPaneId) : undefined) ??
        sessionLeaf ??
        resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
      const tab = createDesignTab(target);
      const newLeaf = createLeaf({ tabs: [tab], activeTabId: tab.id });
      const next = splitPaneNode(st.root, baseLeaf.id, opts?.split ?? 'horizontal', newLeaf);
      commit(next, opts?.preserveFocus ? st.focusedPaneId : newLeaf.id, { zoomedPaneId: null });
    },

    openSimulator(udid, opts) {
      const st = get();

      if (opts?.reuseExisting !== false) {
        for (const leaf of collectLeaves(st.root)) {
          const hit = leaf.tabs.find((t) => Boolean(t.simulator));
          if (hit) {
            const next = modifyLeaf(st.root, leaf.id, (l) => ({
              ...l,
              tabs: l.tabs.map((t) =>
                t.id === hit.id && t.simulator
                  ? { ...t, simulator: { ...t.simulator, ...(udid ? { udid } : {}) } }
                  : t,
              ),
              activeTabId: hit.id,
            }));
            commit(next, leaf.id, { zoomedPaneId: null });
            return;
          }
        }
      }

      if (opts?.targetPaneId && !opts.split && findLeaf(st.root, opts.targetPaneId)) {
        const tab = createSimulatorTab(udid);
        const next = modifyLeaf(st.root, opts.targetPaneId, (l) => insertTabsIntoLeaf(l, [tab]));
        commit(next, opts.targetPaneId, { zoomedPaneId: null });
        return;
      }

      const auxLeaf = findAuxiliaryLeaf(st.root);
      if (auxLeaf) {
        const tab = createSimulatorTab(udid);
        const next = modifyLeaf(st.root, auxLeaf.id, (l) => ({
          ...l,
          tabs: [...l.tabs, tab],
          activeTabId: tab.id,
        }));
        commit(next, auxLeaf.id, { zoomedPaneId: null });
        return;
      }

      const baseLeaf =
        (opts?.targetPaneId ? findLeaf(st.root, opts.targetPaneId) : undefined) ??
        resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
      const tab = createSimulatorTab(udid);
      const newLeaf = createLeaf({ tabs: [tab], activeTabId: tab.id });
      const next = splitPaneNode(st.root, baseLeaf.id, opts?.split ?? 'horizontal', newLeaf);
      commit(next, newLeaf.id, { zoomedPaneId: null });
    },

    updateSimulatorTab(tabId, patch) {
      const st = get();
      let changed = false;
      const updateNode = (node: SplitNode): SplitNode => {
        if (node.kind === 'leaf') {
          if (!node.tabs.some((t) => t.id === tabId && t.simulator)) return node;
          changed = true;
          return {
            ...node,
            tabs: node.tabs.map((t) =>
              t.id === tabId && t.simulator ? { ...t, simulator: { ...t.simulator, ...patch } } : t,
            ),
          };
        }
        const first = updateNode(node.first);
        const second = updateNode(node.second);
        return first === node.first && second === node.second ? node : { ...node, first, second };
      };
      const next = updateNode(st.root);
      if (changed) commit(next, st.focusedPaneId);
    },

    replaceTabWithSession(paneId, tabId, ref) {
      const st = get();
      const draftKey = draftBrowserKey(tabId);
      const newOwnerKey = refKey(ref);
      let migratedBrowsers: Record<string, SessionBrowserDock> | undefined;
      if (st.sessionBrowsers[draftKey]) {
        const draftDock = st.sessionBrowsers[draftKey]!;
        const existingSessionDock = st.sessionBrowsers[newOwnerKey];
        const nextBrowsers = { ...st.sessionBrowsers };
        delete nextBrowsers[draftKey];
        const reboundTabs = draftDock.tabs.map((t) => ({
          ...t,
          browser: { ...t.browser, callerKey: newOwnerKey },
        }));
        nextBrowsers[newOwnerKey] = existingSessionDock
          ? {
              ...existingSessionDock,
              tabs: [...existingSessionDock.tabs, ...reboundTabs],
              activeTabId: draftDock.activeTabId,
              collapsed: draftDock.collapsed,
            }
          : {
              ...draftDock,
              tabs: reboundTabs,
            };
        migratedBrowsers = nextBrowsers;
      }

      const applyToRoot = (root: SplitNode): { next: SplitNode; hitPaneId: string | null } => {
        let hitPaneId: string | null = null;
        for (const leaf of collectLeaves(root)) {
          if (leaf.tabs.some((t) => t.id === tabId)) {
            hitPaneId = leaf.id;
            break;
          }
        }
        const targetId = hitPaneId ?? (findLeaf(root, paneId) ? paneId : null);
        if (!targetId) return { next: root, hitPaneId: null };
        const next = modifyLeaf(root, targetId, (l) => {
          const wasActive = l.activeTabId === tabId;
          const dup = l.tabs.find((t) => t.id !== tabId && sameRef(t.session, ref));
          if (dup) {
            return {
              ...l,
              tabs: l.tabs.filter((t) => t.id !== tabId),
              activeTabId: wasActive ? dup.id : l.activeTabId,
            };
          }
          return {
            ...l,
            tabs: l.tabs.map((t) => (t.id === tabId ? { id: t.id, session: ref } : t)),
            activeTabId: wasActive ? tabId : l.activeTabId,
          };
        });
        return { next, hitPaneId: targetId };
      };

      const activeRes = applyToRoot(st.root);
      if (activeRes.hitPaneId) {
        commit(
          activeRes.next,
          st.focusedPaneId,
          migratedBrowsers ? { sessionBrowsers: migratedBrowsers } : undefined,
        );
        return;
      }

      // Tab may live in a background Workspace Group if the user switched Groups while `sessions.create` was in flight
      let updatedAny = false;
      const nextGroups = st.groups.map((g) => {
        if (g.id === st.activeGroupId) return g;
        const res = applyToRoot(g.root);
        if (!res.hitPaneId) return g;
        updatedAny = true;
        return {
          ...g,
          root: res.next,
          lastChatPaneId: computeLastChatPaneId(res.next, g.focusedPaneId, g.lastChatPaneId),
        };
      });
      if (updatedAny) {
        commitGroups(
          nextGroups,
          st.activeGroupId,
          migratedBrowsers ? { sessionBrowsers: migratedBrowsers } : undefined,
        );
      }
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
      if (tab.session === null && !isAuxiliaryTab(tab)) return false;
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

    closeTabsToLeft(paneId, tabId) {
      const st = get();
      const next = modifyLeaf(st.root, paneId, (l) => {
        const idx = l.tabs.findIndex((t) => t.id === tabId);
        if (idx <= 0) return l;
        const rem = l.tabs.slice(idx);
        const nextActive = rem.some((t) => t.id === l.activeTabId) ? l.activeTabId : tabId;
        return { ...l, tabs: rem, activeTabId: nextActive };
      });
      commit(next, paneId);
    },

    closeTabsToRight(paneId, tabId) {
      const st = get();
      const next = modifyLeaf(st.root, paneId, (l) => {
        const idx = l.tabs.findIndex((t) => t.id === tabId);
        if (idx < 0 || idx >= l.tabs.length - 1) return l;
        const rem = l.tabs.slice(0, idx + 1);
        const nextActive = rem.some((t) => t.id === l.activeTabId) ? l.activeTabId : tabId;
        return { ...l, tabs: rem, activeTabId: nextActive };
      });
      commit(next, paneId);
    },

    closeAllTabs(paneId) {
      const st = get();
      const id = paneId ?? st.focusedPaneId;
      if (!findLeaf(st.root, id)) return;
      const fresh = createDraftTab();
      const next = modifyLeaf(st.root, id, (l) => ({ ...l, tabs: [fresh], activeTabId: fresh.id }));
      commit(next, id);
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

    moveTabToPane(srcPaneId, tabId, destPaneId) {
      if (srcPaneId === destPaneId) return;
      const st = get();
      const res = applyDropOnTree(st.root, { kind: 'tab', paneId: srcPaneId, tabId }, destPaneId, 'center');
      flashSeq += 1;
      commit(res.root, res.focusedPaneId, {
        zoomedPaneId: null,
        flash: { paneId: res.focusedPaneId, seq: flashSeq },
      });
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
