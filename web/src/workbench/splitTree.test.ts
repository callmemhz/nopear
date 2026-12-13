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
});
