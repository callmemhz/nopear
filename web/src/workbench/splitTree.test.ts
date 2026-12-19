import { describe, expect, it } from 'vitest';
import {
  applyDropOnTree,
  buildPresetNode,
  collectLeaves,
  computeBodyDropZone,
  createFileViewerTab,
  createLeaf,
  createSessionTab,
  findRightCompanionAuxiliaryLeaf,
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

  it('opens session-bound embedded browser tabs without spawning loose external split panes, reuses existing tab, and updates metadata', () => {
    const base = createLeaf({ session: s1 });
    useWorkbench.setState({
      groups: [
        {
          id: 'g_emb_1',
          name: 'Group 1',
          root: base,
          focusedPaneId: base.id,
          lastChatPaneId: base.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g_emb_1',
      root: base,
      focusedPaneId: base.id,
      lastChatPaneId: base.id,
      zoomedPaneId: null,
      sessionBrowsers: {},
    });

    useWorkbench.getState().openBrowser('http://localhost:3000', { split: 'horizontal' });
    // Workbench split tree stays 1 single clean session pane (no loose external browser pane!)
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(1);
    let dock = useWorkbench.getState().sessionBrowsers['w1/s1']!;
    expect(dock.tabs).toHaveLength(1);
    const browserTab = dock.tabs[0]!;
    expect(browserTab.browser.url).toBe('http://localhost:3000');
    expect(dock.collapsed).toBe(false);

    // Reuse existing embedded browser tab on localhost preview click / navigation
    useWorkbench.getState().openBrowser('http://localhost:3000/dashboard', { reuseExisting: true });
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(1);
    dock = useWorkbench.getState().sessionBrowsers['w1/s1']!;
    expect(dock.tabs).toHaveLength(1);
    expect(dock.tabs[0]!.browser.url).toBe('http://localhost:3000/dashboard');

    useWorkbench.getState().updateBrowserTab(browserTab.id, { title: 'Dashboard' });
    expect(useWorkbench.getState().sessionBrowsers['w1/s1']!.tabs[0]!.browser.title).toBe('Dashboard');

    // Toggle collapse (`收起`) keeps tab alive in background, toggle again expands side-by-side
    useWorkbench.getState().toggleSessionBrowser('w1/s1');
    expect(useWorkbench.getState().sessionBrowsers['w1/s1']!.collapsed).toBe(true);
    useWorkbench.getState().toggleSessionBrowser('w1/s1');
    expect(useWorkbench.getState().sessionBrowsers['w1/s1']!.collapsed).toBe(false);
  });

  it('jumps directly to already-open sessions and opens unopened sessions in a new tab without overwriting', () => {
    const s5 = { workerId: 'w2', sessionId: 's5' };
    // Setup: Left pane has [s1 (active), s2 (hidden)], Right pane has [s3 (active), s4 (hidden)]
    let left = createLeaf({ session: s1 });
    left = { ...left, tabs: [...left.tabs, createSessionTab(s2)] };
    let right = createLeaf({ session: s3 });
    right = { ...right, tabs: [...right.tabs, createSessionTab(s4)] };
    const splitRoot = splitPaneNode(left, left.id, 'horizontal', right);

    useWorkbench.setState({
      groups: [
        {
          id: 'g_main',
          name: 'Group 1',
          root: splitRoot,
          focusedPaneId: left.id,
          lastChatPaneId: left.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g_main',
      root: splitRoot,
      focusedPaneId: left.id,
      lastChatPaneId: left.id,
      zoomedPaneId: null,
      flash: null,
      sessionBrowsers: {},
    });

    // 1) Clicking s4 (already open as a tab in Right pane) jumps straight to Right pane & activates s4 without overwriting Left pane!
    useWorkbench.getState().openSession(s4);
    let leaves = collectLeaves(useWorkbench.getState().root);
    expect(useWorkbench.getState().focusedPaneId).toBe(right.id);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s1, s2]);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s3, s4]);
    expect(leaves[1]!.activeTabId).toBe(right.tabs[1]!.id);

    // 2) Open Simulator auxiliary split pane on the right (now focusedPaneId = simulator pane, lastChatPaneId = right.id)
    useWorkbench.getState().openSimulator('SIM-1', { split: 'horizontal' });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(3);
    expect(useWorkbench.getState().focusedPaneId).toBe(leaves[2]!.id);

    // 3) Clicking brand-new unopened s5 while Simulator pane is focused opens s5 in a NEW TAB in `lastChatPaneId` (right.id),
    //    NEVER overwriting s3/s4 and NEVER overwriting the Simulator pane!
    useWorkbench.getState().openSession(s5);
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(useWorkbench.getState().focusedPaneId).toBe(right.id);
    expect(leaves[1]!.tabs.map((t) => t.session)).toEqual([s3, s4, s5]);
    expect(leaves[2]!.tabs[0]!.simulator?.udid).toBe('SIM-1');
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

  it('docks Markdown/PDF/Video FileViewer, iOS Simulator, and Browser into a shared multi-tab right panel without clobbering chat panes', () => {
    const chatLeaf = createLeaf({ session: s1 });
    useWorkbench.setState({
      groups: [
        {
          id: 'g_dock',
          name: 'Group 1',
          root: chatLeaf,
          focusedPaneId: chatLeaf.id,
          lastChatPaneId: chatLeaf.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g_dock',
      root: chatLeaf,
      focusedPaneId: chatLeaf.id,
      lastChatPaneId: chatLeaf.id,
      zoomedPaneId: null,
      flash: null,
    });

    // 1) Clicking a Markdown file auto-splits a right-side viewer panel
    useWorkbench.getState().openFileViewer({
      kind: 'path',
      workerId: 'w1',
      sessionId: 's1',
      path: '/repo/README.md',
    });
    let leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0]!.tabs[0]!.session).toEqual(s1);
    expect(leaves[1]!.tabs[0]!.file?.target).toMatchObject({ path: '/repo/README.md' });

    // 2) Clicking a line-range link on the SAME Markdown file updates the hash in-place without duplicating tabs
    useWorkbench.getState().openFileViewer({
      kind: 'path',
      workerId: 'w1',
      sessionId: 's1',
      path: '/repo/README.md',
      hash: '#L10-L25',
    });
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves[1]!.tabs).toHaveLength(1);
    expect(leaves[1]!.tabs[0]!.file?.target).toMatchObject({ path: '/repo/README.md', hash: '#L10-L25' });

    // 3) Opening a PDF file and an iOS Simulator dock into the shared right panel, while Browser embeds inside s1's own session pane!
    useWorkbench.getState().openFileViewer({
      kind: 'blob',
      workerId: 'w1',
      blobHash: 'f'.repeat(64),
      name: 'spec.pdf',
      mediaType: 'application/pdf',
      size: 4096,
    });
    useWorkbench.getState().openSimulator('SIM-UDID-1');
    useWorkbench.getState().openBrowser('http://localhost:5173', { reuseExisting: true });

    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(2);
    expect(leaves[1]!.tabs).toHaveLength(3);
    expect(leaves[1]!.tabs[0]!.file?.target.kind).toBe('path');
    expect(leaves[1]!.tabs[1]!.file?.target.kind).toBe('blob');
    expect(leaves[1]!.tabs[2]!.simulator?.udid).toBe('SIM-UDID-1');
    expect(useWorkbench.getState().sessionBrowsers['w1/s1']?.tabs[0]?.browser.url).toBe('http://localhost:5173');

    // 4) Even while Simulator tab is focused on the right, opening chat session s2 from Sidebar adds a tab to the LEFT chat pane!
    useWorkbench.getState().selectTab(leaves[1]!.id, leaves[1]!.tabs[2]!.id);
    useWorkbench.getState().openSession(s2);
    leaves = collectLeaves(useWorkbench.getState().root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0]!.tabs.map((t) => t.session)).toEqual([s1, s2]);
    expect(leaves[1]!.tabs).toHaveLength(3);
  });

  it('auto-opens session-bound embedded browser without stealing chat focus and avoids reloading on subsequent ifNotOpen calls', () => {
    const sRemote = { workerId: 'w_remote', sessionId: 's1' };
    const chatLeaf = createLeaf({ session: sRemote });
    useWorkbench.setState({
      groups: [
        {
          id: 'g_auto_browser',
          name: 'Group 1',
          root: chatLeaf,
          focusedPaneId: chatLeaf.id,
          lastChatPaneId: chatLeaf.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g_auto_browser',
      root: chatLeaf,
      focusedPaneId: chatLeaf.id,
      lastChatPaneId: chatLeaf.id,
      zoomedPaneId: null,
      flash: null,
      sessionBrowsers: {},
    });
    const chatLeafId = chatLeaf.id;

    // First auto-open embeds browser inside `w_remote/s1` without spawning any extra Workbench pane!
    useWorkbench.getState().openBrowser('https://p-first.nopear.dev/__nopear_auth?t=ticket1', {
      reuseExisting: true,
      workerId: 'w_remote',
      ifNotOpen: true,
      preserveFocus: true,
    });
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(1);
    expect(useWorkbench.getState().focusedPaneId).toBe(chatLeafId);
    let dock = useWorkbench.getState().sessionBrowsers['w_remote/s1']!;
    expect(dock.tabs[0]!.browser).toMatchObject({
      url: 'https://p-first.nopear.dev/__nopear_auth?t=ticket1',
      workerId: 'w_remote',
    });

    // Simulate webview settling onto `https://p-first.nopear.dev/`
    const remoteTabId = dock.tabs[0]!.id;
    useWorkbench.getState().updateBrowserTab(remoteTabId, { url: 'https://p-first.nopear.dev/' });

    // Subsequent auto-open (`ifNotOpen: true`) keeps `https://p-first.nopear.dev/` intact (no reload!)
    useWorkbench.getState().openBrowser('https://p-first.nopear.dev/__nopear_auth?t=ticket2', {
      reuseExisting: true,
      workerId: 'w_remote',
      ifNotOpen: true,
      preserveFocus: true,
    });
    dock = useWorkbench.getState().sessionBrowsers['w_remote/s1']!;
    expect(dock.tabs).toHaveLength(1);
    expect(dock.tabs[0]!.browser.url).toBe('https://p-first.nopear.dev/');

    // A local `localhost:5173` preview adds a 2nd embedded browser tab inside the same session dock!
    useWorkbench.getState().openBrowser('http://localhost:5173', {
      reuseExisting: true,
    });
    dock = useWorkbench.getState().sessionBrowsers['w_remote/s1']!;
    expect(dock.tabs).toHaveLength(2);
    expect(dock.tabs[0]!.browser.workerId).toBe('w_remote');
    expect(dock.tabs[1]!.browser.url).toBe('http://localhost:5173');

    // Agent opening a 3rd browser tab (`reuseExisting: false`) and switching by index
    useWorkbench.getState().openBrowser('https://discord.com/login', {
      reuseExisting: false,
      preserveFocus: true,
    });
    dock = useWorkbench.getState().sessionBrowsers['w_remote/s1']!;
    expect(dock.tabs).toHaveLength(3);
    expect(dock.activeTabId).toBe(dock.tabs[2]!.id);

    useWorkbench.getState().selectBrowserTabByIndex(1, sRemote);
    dock = useWorkbench.getState().sessionBrowsers['w_remote/s1']!;
    expect(dock.activeTabId).toBe(dock.tabs[1]!.id);
  });

  it('binds each Agent browser strictly inside its OWN session (zero loose external panes, travels with session across panes & Groups)', () => {
    const sessA = { workerId: 'w_remote', sessionId: 'sess_A' };
    const sessB = { workerId: 'w_mac', sessionId: 'sess_B' };
    const leftLeaf = createLeaf({ session: sessA });
    const rightLeaf = createLeaf({ session: sessB });
    const twoChatCols = splitPaneNode(leftLeaf, leftLeaf.id, 'horizontal', rightLeaf);

    useWorkbench.setState({
      groups: [
        {
          id: 'g_spatial',
          name: 'Group 1',
          root: twoChatCols,
          focusedPaneId: rightLeaf.id,
          lastChatPaneId: rightLeaf.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g_spatial',
      root: twoChatCols,
      focusedPaneId: rightLeaf.id,
      lastChatPaneId: rightLeaf.id,
      zoomedPaneId: null,
      flash: null,
      sessionBrowsers: {},
    });

    // 1) Session A opens browser -> embeds directly in `sessionBrowsers['w_remote/sess_A']`, keeping 2 clean chat panes!
    const firstA = useWorkbench.getState().ensureBrowserForCaller({
      url: 'https://business.x.com',
      caller: sessA,
    });
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(2);
    expect(useWorkbench.getState().focusedPaneId).toBe(rightLeaf.id);
    expect(useWorkbench.getState().sessionBrowsers['w_remote/sess_A']?.tabs[0]?.id).toBe(firstA.tabId);
    expect(useWorkbench.getState().sessionBrowsers['w_remote/sess_A']?.tabs[0]?.browser.url).toBe(
      'https://business.x.com',
    );

    // Simulate Browser A's `<webview>` mounting with wcId=101
    useWorkbench.getState().updateBrowserTab(firstA.tabId, { wcId: 101 });

    // 2) Session A navigates again -> reuses Browser A (`existingWcId: 101`)
    const secondA = useWorkbench.getState().ensureBrowserForCaller({
      url: 'https://business.x.com/campaigns',
      caller: sessA,
    });
    expect(secondA).toEqual({ tabId: firstA.tabId, existingWcId: 101 });

    // 3) Session B opens its OWN browser -> embeds in `sessionBrowsers['w_mac/sess_B']`, never colliding with Session A!
    const firstB = useWorkbench.getState().ensureBrowserForCaller({
      url: 'https://discord.com/login',
      caller: sessB,
    });
    expect(collectLeaves(useWorkbench.getState().root)).toHaveLength(2);
    expect(useWorkbench.getState().sessionBrowsers['w_mac/sess_B']?.tabs[0]?.id).toBe(firstB.tabId);
    expect(useWorkbench.getState().sessionBrowsers['w_mac/sess_B']?.tabs[0]?.browser.url).toBe(
      'https://discord.com/login',
    );

    // 4) Moving Session A to a brand-new Workspace Group (`Group 2`) carries its embedded browser with it (never pruned/lost!)
    const g2Id = useWorkbench.getState().openSessionInNewGroup(sessA, { moveFromCurrent: true });
    expect(useWorkbench.getState().activeGroupId).toBe(g2Id);
    expect(useWorkbench.getState().sessionBrowsers['w_remote/sess_A']?.tabs[0]).toMatchObject({
      id: firstA.tabId,
      browser: { wcId: 101 },
    });

    // 5) Explicitly closing Session B's tab from Group 1 prunes Session B's browser dock cleanly!
    useWorkbench.getState().selectGroup('g_spatial');
    useWorkbench.getState().closeTab();
    expect(useWorkbench.getState().sessionBrowsers['w_mac/sess_B']).toBeUndefined();
    expect(useWorkbench.getState().sessionBrowsers['w_remote/sess_A']).toBeDefined();
  });

  it('keeps collapsed & background-Group browsers alive for Agent automation without hijacking activeGroupId or forcing drawer open', () => {
    const sessG1 = { workerId: 'w1', sessionId: 's_g1' };
    const sessG2 = { workerId: 'w1', sessionId: 's_g2' };
    const leafG1 = createLeaf({ session: sessG1 });
    const leafG2 = createLeaf({ session: sessG2 });

    useWorkbench.setState({
      groups: [
        {
          id: 'g1',
          name: 'Group 1',
          root: leafG1,
          focusedPaneId: leafG1.id,
          lastChatPaneId: leafG1.id,
          zoomedPaneId: null,
        },
        {
          id: 'g2',
          name: 'Group 2',
          root: leafG2,
          focusedPaneId: leafG2.id,
          lastChatPaneId: leafG2.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'g1',
      root: leafG1,
      focusedPaneId: leafG1.id,
      lastChatPaneId: leafG1.id,
      zoomedPaneId: null,
      flash: null,
      sessionBrowsers: {},
    });

    // 1) Agent in Group 1 opens its embedded browser and mounts wcId 701
    const opened = useWorkbench.getState().ensureBrowserForCaller({
      url: 'https://github.com',
      caller: sessG1,
    });
    useWorkbench.getState().updateBrowserTab(opened.tabId, { wcId: 701, title: 'GitHub' });

    // User clicks "收起" to fold Group 1's embedded browser (`collapsed: true`) and switches to Group 2 (`⌘2`)
    useWorkbench.getState().setSessionBrowserCollapsed('w1/s_g1', true);
    useWorkbench.getState().selectGroup('g2');
    expect(useWorkbench.getState().activeGroupId).toBe('g2');

    // 2) While user works in Group 2, Agent in Group 1 continues driving its browser in the background:
    //    - Reuses `existingWcId: 701`
    //    - Does NOT yank user away from Group 2
    //    - Respects `collapsed: true` while background-operating an already-mounted webview!
    const reused = useWorkbench.getState().ensureBrowserForCaller({
      url: 'https://github.com/pulls',
      caller: sessG1,
    });
    expect(reused).toEqual({ tabId: opened.tabId, existingWcId: 701 });
    expect(useWorkbench.getState().activeGroupId).toBe('g2');
    expect(useWorkbench.getState().sessionBrowsers['w1/s_g1']?.collapsed).toBe(true);

    useWorkbench.getState().updateBrowserTab(opened.tabId, {
      url: 'https://github.com/pulls',
      title: 'Pull Requests',
    });
    expect(useWorkbench.getState().sessionBrowsers['w1/s_g1']?.tabs[0]?.browser).toMatchObject({
      wcId: 701,
      url: 'https://github.com/pulls',
      title: 'Pull Requests',
    });
  });
});
