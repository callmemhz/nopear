import { describe, expect, it } from 'vitest';
import {
  applyDropOnTree,
  buildPresetNode,
  collectLeaves,
  computeBodyDropZone,
  createLeaf,
  createSessionTab,
  insertTabsIntoLeaf,
  splitPaneNode,
  useWorkbench,
} from './splitTree';

describe('splitTree group tabs & 6-zone drag-and-drop', () => {
  const s1 = { workerId: 'w1', sessionId: 's1' };
  const s2 = { workerId: 'w1', sessionId: 's2' };
  const s3 = { workerId: 'w2', sessionId: 's3' };
  const s4 = { workerId: 'w2', sessionId: 's4' };

  it('reorders tabs in-group, tears off tab to split edge, swaps pane groups, and merges groups back', () => {
    let leaf = createLeaf({ session: s1 });
    leaf = insertTabsIntoLeaf(leaf, [createSessionTab(s2), createSessionTab(s3)]);
    expect(leaf.tabs.map((t) => t.session)).toEqual([s1, s2, s3]);

    // 1) Reorder tab s3 to index 0
    const s3Tab = leaf.tabs[2]!;
    let res = applyDropOnTree(leaf, { kind: 'tab', paneId: leaf.id, tabId: s3Tab.id }, leaf.id, 'center', 0);
    expect(collectLeaves(res.root)[0]!.tabs.map((t) => t.session)).toEqual([s3, s1, s2]);

    // 2) Tear off s2 to right split
    const s2Tab = collectLeaves(res.root)[0]!.tabs[2]!;
    res = applyDropOnTree(res.root, { kind: 'tab', paneId: leaf.id, tabId: s2Tab.id }, leaf.id, 'right');
    let leaves = collectLeaves(res.root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s3, s1]);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s2]);

    // 3) Drop sidebar session s4 onto right group center (merge into tabs)
    const rightId = leaves[1]!.id;
    res = applyDropOnTree(res.root, { kind: 'session', session: s4 }, rightId, 'center');
    leaves = collectLeaves(res.root);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s2, s4]);

    // 4) Swap entire right group with left group
    const leftId = leaves[0]!.id;
    res = applyDropOnTree(res.root, { kind: 'pane', paneId: rightId }, leftId, 'swap');
    leaves = collectLeaves(res.root);
    expect(leaves[0]!.id).toBe(rightId);
    expect(leaves[1]!.id).toBe(leftId);

    // 5) Preset `single` merges all unique tabs without losing any
    const single = buildPresetNode('single', res.root);
    expect(collectLeaves(single.root)).toHaveLength(1);
    expect(collectLeaves(single.root)[0]!.tabs.map((t) => t.session)).toEqual([s2, s4, s3, s1]);
  });

  it('computes 6 directional drop zones accurately', () => {
    expect(computeBodyDropZone(10, 200, 400, 400)).toBe('left');
    expect(computeBodyDropZone(390, 200, 400, 400)).toBe('right');
    expect(computeBodyDropZone(200, 20, 400, 400)).toBe('top');
    expect(computeBodyDropZone(200, 385, 400, 400)).toBe('bottom');
    expect(computeBodyDropZone(200, 140, 400, 400)).toBe('center');
    expect(computeBodyDropZone(200, 260, 400, 400)).toBe('swap');
  });

  it('builds 2x2 grid preset cleanly', () => {
    const a = createLeaf({ session: s1 });
    const b = createLeaf({ session: s2 });
    const two = splitPaneNode(a, a.id, 'horizontal', b);
    const grid = buildPresetNode('grid2x2', two);
    expect(collectLeaves(grid.root)).toHaveLength(4);
  });

  it('opens split-pane built-in browser tabs, reuses existing tab when requested, and updates browser metadata', () => {
    const base = createLeaf({ session: s1 });
    useWorkbench.setState({ root: base, focusedPaneId: base.id, zoomedPaneId: null });

    useWorkbench.getState().openBrowser('http://localhost:3000', { split: 'horizontal' });
    let leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(2);
    const browserTab = leaves[1]!.tabs[0]!;
    expect(browserTab.browser?.url).toBe('http://localhost:3000');

    // Reuse existing browser tab on localhost preview click / agent navigation
    useWorkbench.getState().openBrowser('http://localhost:3000/dashboard', { split: 'horizontal', reuseExisting: true });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(2);
    expect(leaves[1]!.tabs).toHaveLength(1);
    expect(leaves[1]!.tabs[0]!.browser?.url).toBe('http://localhost:3000/dashboard');

    useWorkbench.getState().updateBrowserTab(browserTab.id, { title: 'Dashboard' });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves[1]!.tabs[0]!.browser?.title).toBe('Dashboard');
  });

  it('predictably opens sidebar sessions in focused chat pane, ignores hidden tabs in other panes, and never overwrites browser pane', () => {
    // Setup: Left pane has [s1 (active), s2 (hidden)], Right pane has [s3 (active), s4 (hidden)]
    let left = createLeaf({ session: s1 });
    left = { ...left, tabs: [...left.tabs, createSessionTab(s2)] };
    let right = createLeaf({ session: s3 });
    right = { ...right, tabs: [...right.tabs, createSessionTab(s4)] };
    const splitRoot = splitPaneNode(left, left.id, 'horizontal', right);

    useWorkbench.setState({
      root: splitRoot,
      focusedPaneId: left.id,
      lastChatPaneId: left.id,
      zoomedPaneId: null,
      flash: null,
    });

    // 1) Clicking s4 (which was a hidden inactive tab in Right pane) while Left pane is focused:
    //    MUST open in Left pane (replacing active s1 -> s4) and remove hidden s4 duplicate from Right pane!
    useWorkbench.getState().openSession(s4);
    let leaves = collectLeaves(useWorkbench.getState().root);
    expect(useWorkbench.getState().focusedPaneId).toBe(left.id);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s4, s2]);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s3]);

    // 2) Clicking s3 (which IS visibly active on screen in Right pane) focuses Right pane without duplicating
    useWorkbench.getState().openSession(s3);
    expect(useWorkbench.getState().focusedPaneId).toBe(right.id);

    // 3) Open Built-in Browser split pane (now focusedPaneId = browser pane, lastChatPaneId = right.id)
    useWorkbench.getState().openBrowser('http://localhost:5173', { split: 'horizontal' });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(3);
    const browserLeafId = leaves[2]!.id;
    expect(useWorkbench.getState().focusedPaneId).toBe(browserLeafId);

    // Clicking s1 in Sidebar while Browser pane is focused MUST land in `lastChatPaneId` (right.id), NOT overwrite Browser!
    useWorkbench.getState().openSession(s1);
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(useWorkbench.getState().focusedPaneId).toBe(right.id);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s1]);
    expect(leaves[2]!.tabs[0]!.browser?.url).toBe('http://localhost:5173');

    // 4) Explicit `{ newTab: true }` (Option+Click) appends a tab instead of replacing
    useWorkbench.getState().openSession(s3, { newTab: true });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s1, s3]);
  });

  it('closes tabs to left, to right, others, and all tabs cleanly', () => {
    const t1 = createSessionTab(s1);
    const t2 = createSessionTab(s2);
    const t3 = createSessionTab(s3);
    const t4 = createSessionTab(s4);
    const leaf = createLeaf({ tabs: [t1, t2, t3, t4], activeTabId: t1.id });
    useWorkbench.setState({
      root: leaf,
      focusedPaneId: leaf.id,
      lastChatPaneId: leaf.id,
      zoomedPaneId: null,
      flash: null,
    });

    // Close left of t2 -> removes t1 and activates t2 (since active t1 was closed)
    useWorkbench.getState().closeTabsToLeft(leaf.id, t2.id);
    let cur = collectLeaves(useWorkbench.getState().root)[0]!;
    expect(cur.tabs.map((t) => t.session)).toEqual([s2, s3, s4]);
    expect(cur.activeTabId).toBe(t2.id);

    // Close right of t3 -> removes t4 and preserves active t2
    useWorkbench.getState().closeTabsToRight(leaf.id, t3.id);
    cur = collectLeaves(useWorkbench.getState().root)[0]!;
    expect(cur.tabs.map((t) => t.session)).toEqual([s2, s3]);
    expect(cur.activeTabId).toBe(t2.id);

    // Close others around t3 -> keeps only t3
    useWorkbench.getState().closeOtherTabs(leaf.id, t3.id);
    cur = collectLeaves(useWorkbench.getState().root)[0]!;
    expect(cur.tabs.map((t) => t.session)).toEqual([s3]);
    expect(cur.activeTabId).toBe(t3.id);

    // Close all -> resets pane group to 1 fresh draft tab without collapsing split layout
    useWorkbench.getState().closeAllTabs(leaf.id);
    cur = collectLeaves(useWorkbench.getState().root)[0]!;
    expect(cur.tabs).toHaveLength(1);
    expect(cur.tabs[0]!.session).toBeNull();
  });

  it('moves tab from Group 2 into Group 1 via drag (both center & lower-center), moveTabToPane, or moveFromOtherPanes', () => {
    // 1) Dragging single tab from Group 2 onto lower-center (`swap` zone) of Group 1 merges into Group 1 and closes Group 2
    const g1 = createLeaf({ session: s1 });
    const g2 = createLeaf({ session: s2 });
    const root1 = splitPaneNode(g1, g1.id, 'horizontal', g2);
    const dropped = applyDropOnTree(root1, { kind: 'tab', paneId: g2.id, tabId: g2.tabs[0]!.id }, g1.id, 'swap');
    const afterDrag = collectLeaves(dropped.root);
    expect(afterDrag).toHaveLength(1);
    expect(afterDrag[0]!.tabs.map((t) => t.session)).toEqual([s1, s2]);

    // 2) Tab Right-Click `moveTabToPane(g2.id, tabId, g1.id)` moves tab into Group 1 and collapses empty Group 2
    const g1b = createLeaf({ session: s1 });
    const g2b = createLeaf({ session: s2 });
    useWorkbench.setState({
      root: splitPaneNode(g1b, g1b.id, 'horizontal', g2b),
      focusedPaneId: g2b.id,
      lastChatPaneId: g2b.id,
      zoomedPaneId: null,
      flash: null,
    });
    useWorkbench.getState().moveTabToPane(g2b.id, g2b.tabs[0]!.id, g1b.id);
    let leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(1);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s1, s2]);

    // 3) Sidebar Right-Click `openSession(s2, { targetPaneId: g1c.id, newTab: true, moveFromOtherPanes: true })`
    //    moves s2 out of Group 2 into Group 1!
    const g1c = createLeaf({ session: s1 });
    const g2c = createLeaf({ session: s2 });
    useWorkbench.setState({
      root: splitPaneNode(g1c, g1c.id, 'horizontal', g2c),
      focusedPaneId: g2c.id,
      lastChatPaneId: g2c.id,
      zoomedPaneId: null,
      flash: null,
    });
    useWorkbench.getState().openSession(s2, { targetPaneId: g1c.id, newTab: true, moveFromOtherPanes: true });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(1);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s1, s2]);
  });

  it('manages top-level Workspace Groups independently, allowing free multi-panel splits & tabs inside each Group', () => {
    const p1 = createLeaf({ session: s1 });
    useWorkbench.setState({
      groups: [
        {
          id: 'g1',
          name: 'Group 1',
          root: p1,
          focusedPaneId: p1.id,
          lastChatPaneId: p1.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g1',
      root: p1,
      focusedPaneId: p1.id,
      lastChatPaneId: p1.id,
      zoomedPaneId: null,
      flash: null,
    });

    // Put s2 and s3 into Group 1 as tabs, then tile them into 3 split panels ALL inside Group 1!
    useWorkbench.getState().openSession(s2, { newTab: true });
    useWorkbench.getState().openSession(s3, { newTab: true });
    useWorkbench.getState().tileActiveGroupTabs();
    expect(useWorkbench.getState().groups).toHaveLength(1);
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(3);

    // Create Group 2 with s4 — Group 2 starts as its own clean canvas while Group 1 preserves its 3 split panels!
    const g2Id = useWorkbench.getState().openSessionInNewGroup(s4, { name: 'iOS 联调' });
    expect(useWorkbench.getState().groups).toHaveLength(2);
    expect(useWorkbench.getState().activeGroupId).toBe(g2Id);
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(1);
    expect(collectLeaves(useWorkbench.getState().root)[0]!.tabs[0]!.session).toEqual(s4);

    // Switch back to Group 1 via `selectGroupByIndex(0)` (`⌘1`) and Group 2 via `selectGroupByIndex(1)` (`⌘2`)
    useWorkbench.getState().selectGroupByIndex(0);
    expect(useWorkbench.getState().activeGroupId).toBe('g1');
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(3);
    useWorkbench.getState().selectGroupByIndex(1);
    expect(useWorkbench.getState().activeGroupId).toBe(g2Id);
    useWorkbench.getState().selectGroupByIndex(0);

    // Move s4 from Group 2 into Group 1 -> inserts into Group 1's focused panel ([s1, s4], [s2], [s3])
    useWorkbench.getState().moveSessionToGroup(s4, 'g1');
    const g1Sessions = collectLeaves(useWorkbench.getState().root).flatMap((l) => l.tabs.map((t) => t.session));
    expect(g1Sessions).toEqual([s1, s4, s2, s3]);
  });
});
