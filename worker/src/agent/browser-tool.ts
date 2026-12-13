// browser: worker-native tool wrapper for shared browser-use on BrowserManager's persistent Chromium.
// Humans can watch and take over the exact same browser instance (e.g. log in, pass CAPTCHA)
// from NoPear's remote browser viewer, and the agent can seamlessly continue operating on it.
import type { BrowserActionParams, BrowserManager } from '../browser';
import { defineTool, type ToolDefinition } from './tools/types';

const Params = {
  type: 'object' as const,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
        'navigate',
        'screenshot',
        'snapshot',
        'click',
        'type',
        'press',
        'scroll',
        'eval',
        'tabs',
        'new_tab',
        'switch_tab',
        'close_tab',
        'cdp_info',
      ],
      description: 'Browser action to perform on the shared built-in Chromium',
    },
    url: { type: 'string', description: 'Target URL for navigate / new_tab' },
    targetId: { type: 'string', description: 'Optional tab targetId for switch_tab / close_tab / targeting a specific tab' },
    selector: { type: 'string', description: 'CSS selector for click / type' },
    x: { type: 'number', description: 'Viewport X coordinate for click' },
    y: { type: 'number', description: 'Viewport Y coordinate for click' },
    text: { type: 'string', description: 'Text to insert for type' },
    clear: { type: 'boolean', description: 'Clear existing input value before typing (when selector is given)' },
    submit: { type: 'boolean', description: 'Press Enter after typing' },
    key: { type: 'string', description: 'Key name for press (e.g. Enter, Escape, Tab, Backspace)' },
    deltaX: { type: 'number', description: 'Horizontal scroll delta' },
    deltaY: { type: 'number', description: 'Vertical scroll delta (positive = down)' },
    expression: { type: 'string', description: 'JavaScript expression for eval' },
  },
};

export function createBrowserTool(browser: BrowserManager): ToolDefinition {
  return defineTool({
    name: 'remote_browser',
    label: 'Remote Browser',
    description:
      '操作远程开发机上的内置共享 Chromium 浏览器（支持导航、截图、DOM 快照、点击、输入、按键、滚动、执行 JS、多标签页）。' +
      '用户可通过 NoPear 右上角「端口 → 内置浏览器」实时查看和接管同一个浏览器（比如手动登录或过验证码），登录态持久化共享。',
    parameters: Params,
    async execute(_toolCallId, params) {
      const res = await browser.runAction(params as unknown as BrowserActionParams);
      if (res.screenshotBase64) {
        return {
          content: [
            { type: 'text', text: res.text },
            { type: 'image', data: res.screenshotBase64, mimeType: 'image/jpeg' },
          ],
        };
      }
      return { content: [{ type: 'text', text: res.text }] };
    },
  });
}
