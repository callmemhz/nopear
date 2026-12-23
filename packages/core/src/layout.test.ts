import { describe, expect, it } from 'vitest';
import {
  CHAT_COLUMN_MAX_PX,
  CHAT_COLUMN_MIN_PX,
  computeChatColumnMaxWidth,
} from './layout';

describe('computeChatColumnMaxWidth', () => {
  it('fills 100% of narrow containers (phone, Chrome side panel, narrow split pane)', () => {
    expect(computeChatColumnMaxWidth(375)).toBe(375);
    expect(computeChatColumnMaxWidth(420)).toBe(420);
    expect(computeChatColumnMaxWidth(760)).toBe(760);
  });

  it('holds readable minimum before scaling at 88% across laptop and desktop panes', () => {
    expect(computeChatColumnMaxWidth(820)).toBe(CHAT_COLUMN_MIN_PX);
    expect(computeChatColumnMaxWidth(1000)).toBe(880);
    expect(computeChatColumnMaxWidth(1200)).toBe(1056);
    expect(computeChatColumnMaxWidth(1480)).toBe(1302);
  });

  it('caps at CHAT_COLUMN_MAX_PX on ultra-wide monitors and handles invalid inputs safely', () => {
    expect(computeChatColumnMaxWidth(1800)).toBe(CHAT_COLUMN_MAX_PX);
    expect(computeChatColumnMaxWidth(2560)).toBe(CHAT_COLUMN_MAX_PX);
    expect(computeChatColumnMaxWidth(0)).toBe(CHAT_COLUMN_MIN_PX);
    expect(computeChatColumnMaxWidth(Number.NaN)).toBe(CHAT_COLUMN_MIN_PX);
  });
});
