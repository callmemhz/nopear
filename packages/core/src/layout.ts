// Shared adaptive chat column sizing across Web, macOS split-panes, Chrome Extension, and Mobile/iPad.
// - Narrow panes (<= 760px): fills 100% of available pane width without wasted margins.
// - Medium to wide panes (864px..1636px): scales smoothly at 88% of the pane width.
// - Ultra-wide displays (>= 1636px): caps at 1440px so lines stay readable with balanced editorial margins.

export const CHAT_COLUMN_MIN_PX = 760;
export const CHAT_COLUMN_RATIO = 0.88;
export const CHAT_COLUMN_MAX_PX = 1440;

export function computeChatColumnMaxWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return CHAT_COLUMN_MIN_PX;
  }
  const scaled = Math.min(
    CHAT_COLUMN_MAX_PX,
    Math.max(CHAT_COLUMN_MIN_PX, Math.round(containerWidth * CHAT_COLUMN_RATIO)),
  );
  return Math.min(containerWidth, scaled);
}
