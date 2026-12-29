// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DesignPane } from './DesignPane';
import { engine } from '../engine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement;
let root: Root;

function setNativeValue(input: HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(input) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DesignPane', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    if (el) el.remove();
  });

  it('renders multi-artboard stage, collects circled region pin annotations, and batch-submits structured prompt', async () => {
    const rpcSpy = vi.spyOn(engine, 'rpc').mockResolvedValue({
      doc: {
        sessionId: 'cli_design_1',
        title: '首页卡片方案对比',
        updatedAt: '2026-12-29T02:00:00.000Z',
        artboards: [
          {
            id: 'variant-a',
            title: '方案 A · 极简横排',
            subtitle: '信息密度更高',
            width: 1200,
            height: 800,
            html: '<section data-section="hero"><h1>Hero A</h1></section>',
            updatedAt: '2026-12-29T02:00:00.000Z',
          },
          {
            id: 'variant-b',
            title: '方案 B · 大图瀑布流',
            width: 390,
            height: 844,
            html: '<section data-section="feed"><h1>Feed B</h1></section>',
            updatedAt: '2026-12-29T02:00:00.000Z',
          },
        ],
      },
    } as never);
    const sendSpy = vi.spyOn(engine, 'send').mockResolvedValue(undefined as never);

    await act(async () => {
      root.render(<DesignPane workerId="w_local" sessionId="cli_design_1" />);
    });

    expect(rpcSpy).toHaveBeenCalledWith('w_local', 'designs.get', { sessionId: 'cli_design_1' });
    expect(el.textContent).toContain('首页卡片方案对比');
    expect(el.textContent).toContain('方案 A · 极简横排');
    expect(el.textContent).toContain('方案 B · 大图瀑布流');

    // Switch to Circle-to-Modify mode
    const selectModeBtn = el.querySelector<HTMLButtonElement>('[data-testid="design-mode-select"]')!;
    await act(async () => {
      selectModeBtn.click();
    });

    // Simulate iframe bridge dispatching a circled element selection on Variant A
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'nopear-design-select',
            artboardId: 'variant-a',
            selection: {
              kind: 'element',
              rect: { x: 40, y: 60, w: 320, h: 120 },
              selector: 'section["hero"] > h1',
              textPreview: 'Hero A',
              htmlSnippet: '<h1>Hero A</h1>',
            },
          },
        }),
      );
    });

    const input1 = el.querySelector<HTMLTextAreaElement>('[data-testid="design-pin-input"]')!;
    expect(input1).not.toBeNull();
    await act(async () => {
      setNativeValue(input1, '主标题字号缩小一档，右侧加筛选胶囊');
    });
    const addBtn1 = el.querySelector<HTMLButtonElement>('[data-testid="design-pin-add"]')!;
    await act(async () => {
      addBtn1.click();
    });

    // Simulate a second drag-lasso selection on Variant B
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'nopear-design-select',
            artboardId: 'variant-b',
            selection: {
              kind: 'region',
              rect: { x: 16, y: 180, w: 358, h: 240 },
              selector: 'section["feed"]',
            },
          },
        }),
      );
    });

    const input2 = el.querySelector<HTMLTextAreaElement>('[data-testid="design-pin-input"]')!;
    await act(async () => {
      setNativeValue(input2, '改成双列网格，保留时长角标');
    });
    const addBtn2 = el.querySelector<HTMLButtonElement>('[data-testid="design-pin-add"]')!;
    await act(async () => {
      addBtn2.click();
    });

    const submitBtn = el.querySelector<HTMLButtonElement>('[data-testid="design-batch-submit"]')!;
    expect(submitBtn.textContent).toContain('发送修改意见 (2)');
    await act(async () => {
      submitBtn.click();
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const sentPrompt = sendSpy.mock.calls[0]?.[2] as string;
    expect(sentPrompt).toContain('首页卡片方案对比');
    expect(sentPrompt).toContain('#1 画板「方案 A · 极简横排」(id: `variant-a`)');
    expect(sentPrompt).toContain('主标题字号缩小一档，右侧加筛选胶囊');
    expect(sentPrompt).toContain('#2 画板「方案 B · 大图瀑布流」(id: `variant-b`)');
    expect(sentPrompt).toContain('改成双列网格，保留时长角标');
  });
});
