// browser: worker-native pi tool for shared browser-use on the persistent built-in Chromium.
// Humans can watch and take over the exact same browser instance (e.g. log in, pass CAPTCHA)
// from NoPear's remote browser viewer, and the agent can seamlessly continue operating on it.
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { BrowserActionParams, BrowserManager } from '../browser';

const Params = Type.Object({
  action: Type.Union([
    Type.Literal('navigate'),
    Type.Literal('screenshot'),
    Type.Literal('snapshot'),
    Type.Literal('click'),
    Type.Literal('type'),
    Type.Literal('press'),
    Type.Literal('scroll'),
    Type.Literal('eval'),
    Type.Literal('tabs'),
    Type.Literal('new_tab'),
    Type.Literal('switch_tab'),
    Type.Literal('close_tab'),
    Type.Literal('cdp_info'),
  ], { description: 'Browser action to perform on the shared built-in Chromium' }),
  url: Type.Optional(Type.String({ description: 'Target URL for navigate / new_tab' })),
  targetId: Type.Optional(Type.String({ description: 'Optional tab targetId for switch_tab / close_tab / targeting a specific tab' })),
  selector: Type.Optional(Type.String({ description: 'CSS selector for click / type' })),
  x: Type.Optional(Type.Number({ description: 'Viewport X coordinate for click' })),
  y: Type.Optional(Type.Number({ description: 'Viewport Y coordinate for click' })),
  text: Type.Optional(Type.String({ description: 'Text to insert for type' })),
  clear: Type.Optional(Type.Boolean({ description: 'Clear existing input value before typing (when selector is given)' })),
  submit: Type.Optional(Type.Boolean({ description: 'Press Enter after typing' })),
  key: Type.Optional(Type.String({ description: 'Key name for press (e.g. Enter, Escape, Tab, Backspace)' })),
  deltaX: Type.Optional(Type.Number({ description: 'Horizontal scroll delta' })),
  deltaY: Type.Optional(Type.Number({ description: 'Vertical scroll delta (positive = down)' })),
  expression: Type.Optional(Type.String({ description: 'JavaScript expression for eval' })),
});

export function createBrowserTool(browser: BrowserManager): ToolDefinition {
  return defineTool({
    name: 'browser',
    label: 'Browser',
    description: '操作远程开发机上的内置共享 Chromium 浏览器（支持导航、截图、DOM 快照、点击、输入、按键、滚动、执行 JS、多标签页）。'
      + '用户可通过 NoPear 右上角「端口 → 内置浏览器」实时查看和接管同一个浏览器（比如手动登录或过验证码），登录态持久化共享。'
      + 'Operate the shared persistent Chromium on this machine; users can watch and take over the exact same browser in NoPear.',
    parameters: Params,
    async execute(_toolCallId, params) {
      const res = await browser.runAction(params as BrowserActionParams);
      if (res.screenshotBase64) {
        return {
          content: [
            { type: 'text', text: res.text },
            { type: 'image', data: res.screenshotBase64, mimeType: 'image/jpeg' },
          ],
          details: {},
        };
      }
      return { content: [{ type: 'text', text: res.text }], details: {} };
    },
  }) as unknown as ToolDefinition;
}
