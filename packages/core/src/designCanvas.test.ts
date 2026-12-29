import { describe, expect, it } from 'vitest';
import {
  buildDesignIframeSrcDoc,
  extractDesignToolAction,
  formatDesignAdoptPrompt,
  formatDesignAnnotationsPrompt,
  isDesignOpenTrigger,
} from './designCanvas';

describe('designCanvas helpers', () => {
  it('recognizes design_canvas tool calls across native and MCP runtimes', () => {
    expect(extractDesignToolAction('design_canvas', { action: 'present', artboards: [{}, {}] })).toEqual({
      action: 'present',
      count: 2,
    });
    expect(extractDesignToolAction('mcp__nopear__design_canvas', { action: 'upsert', artboards: [{}] })).toEqual({
      action: 'upsert',
      count: 1,
    });
    expect(isDesignOpenTrigger('mcp__nopear__design_canvas', { action: 'present' })).toBe(true);
    expect(isDesignOpenTrigger('design_canvas', { action: 'get' })).toBe(false);
    expect(isDesignOpenTrigger('bash', { command: 'ls' })).toBe(false);
  });

  it('wraps HTML fragments and full documents with the selection bridge and formats pin annotations', () => {
    const frag = buildDesignIframeSrcDoc({ id: 'ab_a', html: '<div class="p-4">方案 A</div>' }, 'select');
    expect(frag).toContain('cdn.tailwindcss.com');
    expect(frag).toContain('nopear-design-select');

    const full = buildDesignIframeSrcDoc(
      { id: 'ab_b', html: '<!doctype html><html><body><h1>Full</h1></body></html>' },
      'play',
    );
    expect(full).toContain('nopear-design-select');
    expect(full).toContain('</script></body>');

    const prompt = formatDesignAnnotationsPrompt('Studio 首页改版', [
      {
        id: 'pin_1',
        index: 1,
        artboardId: 'ab_a',
        artboardTitle: '方案 A · 紧凑深色',
        selection: {
          kind: 'region',
          rect: { x: 24, y: 80, w: 320, h: 120 },
          selector: 'header.topbar > button.cta',
          textPreview: '立即创建项目',
          htmlSnippet: '<button class="cta">立即创建项目</button>',
        },
        comment: '顶部太挤了，按钮移到右侧并参考方案 B 的圆角',
      },
    ]);
    expect(prompt).toContain('#1 画板「方案 A · 紧凑深色」');
    expect(prompt).toContain('顶部太挤了，按钮移到右侧并参考方案 B 的圆角');
    expect(formatDesignAdoptPrompt({ id: 'ab_b', title: '方案 B', width: 1280, height: 800 })).toContain('方案 B');
  });
});
