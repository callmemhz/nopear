// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SelectMenu, type SelectOption } from './SelectMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement;
let root: Root;

const MODELS: SelectOption[] = [
  { value: 'anthropic/claude-sonnet-4-5', label: 'Claude Sonnet 4.5', hint: 'anthropic/claude-sonnet-4-5', group: 'Anthropic' },
  { value: 'openai/gpt-5-codex', label: 'GPT-5 Codex', hint: 'openai/gpt-5-codex', group: 'OpenAI' },
  { value: 'openrouter-free/qwen-3-coder:free', label: 'Qwen 3 Coder', hint: 'openrouter-free/qwen-3-coder:free', group: 'OpenRouter Free' },
  { value: 'openrouter-free/deepseek-r1:free', label: 'DeepSeek R1', hint: 'openrouter-free/deepseek-r1:free', group: 'OpenRouter Free' },
  { value: 'disabled/model', label: 'Unavailable Model', disabled: true, group: 'Other' },
];

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  el.remove();
});

describe('SelectMenu', () => {
  it('filters options via multi-keyword search and commits selection on Enter or click', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <SelectMenu
          value="anthropic/claude-sonnet-4-5"
          options={MODELS}
          searchable={true}
          searchPlaceholder="搜索模型…"
          title="模型"
          onChange={onChange}
        />,
      );
    });

    const trigger = el.querySelector<HTMLButtonElement>('[role="combobox"][title="模型"]')!;
    expect(trigger.textContent).toContain('Claude Sonnet 4.5');

    await act(async () => { trigger.click(); });
    const search = document.body.querySelector<HTMLInputElement>('input[placeholder="搜索模型…"]')!;
    expect(search).not.toBeNull();

    await act(async () => { typeInto(search, 'free deepseek'); });
    const visibleOptions = document.body.querySelectorAll('[role="option"]');
    expect(visibleOptions).toHaveLength(1);
    expect(visibleOptions[0]!.textContent).toContain('DeepSeek R1');

    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('openrouter-free/deepseek-r1:free');
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
  });
});
