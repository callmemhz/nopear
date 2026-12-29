import { fileViewerTabMeta, type FileViewerTarget } from '../lib/fileViewer';
import type { InlinePreviewTarget } from '../lib/preview';
import { useResizable } from '../lib/useResizable';
import { DesignPane } from './DesignPane';
import { Drawer } from './Drawer';
import { FileViewerPane } from './FileViewerPane';
import { Icon } from './Icons';
import { PreviewPaneBody } from './PreviewPane';

export type RightDockItem =
  | { id: string; kind: 'file'; target: FileViewerTarget }
  | { id: string; kind: 'preview'; target: InlinePreviewTarget }
  | { id: string; kind: 'design'; target: { workerId: string; sessionId: string }; title?: string };

function dockItemLabel(item: RightDockItem): { icon: string; title: string; subtitle?: string } {
  if (item.kind === 'file') {
    const m = fileViewerTabMeta(item.target);
    return { icon: m.icon, title: m.title, subtitle: m.subtitle };
  }
  if (item.kind === 'design') {
    return {
      icon: '🎨',
      title: item.title ? `Design · ${item.title}` : 'Design 画布',
      subtitle: '无限对比画布 · 圈选局部修改',
    };
  }
  return {
    icon: '🌐',
    title: item.target.title || `localhost:${item.target.port}`,
    subtitle: item.target.url,
  };
}

function RightDockContent({
  items,
  activeId,
  dragging,
  onSelect,
  onCloseItem,
  onCloseAll,
}: {
  items: RightDockItem[];
  activeId: string;
  dragging: boolean;
  onSelect: (id: string) => void;
  onCloseItem: (id: string) => void;
  onCloseAll: () => void;
}) {
  const active = items.find((i) => i.id === activeId) ?? items[0];
  if (!active) return null;

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-app">
      {/* Multi-Tab Strip for Unified Right-Side Workspace */}
      <div className="flex h-[31px] shrink-0 select-none items-center border-b border-line bg-side/90">
        <div className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto">
          {items.map((item) => {
            const isActive = item.id === active.id;
            const meta = dockItemLabel(item);
            return (
              <div
                key={item.id}
                onClick={() => onSelect(item.id)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onCloseItem(item.id);
                  }
                }}
                title={meta.subtitle ? `${meta.title} · ${meta.subtitle}` : meta.title}
                className={`group relative flex h-full max-w-[196px] min-w-[96px] cursor-pointer items-center gap-1.5 border-r border-line px-2.5 text-[12px] transition-colors ${
                  isActive
                    ? 'bg-panel font-medium text-ink'
                    : 'text-subtle hover:bg-hover/75 hover:text-ink'
                }`}
              >
                {isActive && <span className="absolute inset-x-0 top-0 h-[2.5px] bg-accent" />}
                <span aria-hidden className="shrink-0 text-[11.5px] leading-none">
                  {meta.icon}
                </span>
                <span className="min-w-0 flex-1 truncate">{meta.title}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseItem(item.id);
                  }}
                  title="关闭此标签页"
                  aria-label={`关闭 ${meta.title}`}
                  className={`grid h-4 w-4 shrink-0 place-items-center rounded text-subtle hover:bg-active hover:text-ink ${
                    isActive ? 'opacity-80' : 'opacity-0 group-hover:opacity-80'
                  }`}
                >
                  <Icon name="x" size={10} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center px-1.5">
          <button
            type="button"
            onClick={onCloseAll}
            title="收起右侧面板"
            aria-label="收起右侧面板"
            className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <Icon name="x" size={13.5} />
          </button>
        </div>
      </div>

      {/* Active Viewer Body */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {active.kind === 'file' ? (
          <FileViewerPane key={active.id} target={active.target} />
        ) : active.kind === 'design' ? (
          <DesignPane
            key={active.id}
            workerId={active.target.workerId}
            sessionId={active.target.sessionId}
          />
        ) : (
          <PreviewPaneBody key={active.id} target={active.target} dragging={dragging} />
        )}
      </div>
    </div>
  );
}

export function RightDockPane({
  items,
  activeId,
  compact = false,
  onSelect,
  onCloseItem,
  onCloseAll,
}: {
  items: RightDockItem[];
  activeId: string;
  compact?: boolean;
  onSelect: (id: string) => void;
  onCloseItem: (id: string) => void;
  onCloseAll: () => void;
}) {
  const { width, dragging, handleProps } = useResizable({
    storageKey: 'nopear:right-dock-w',
    min: 360,
    max: 1280,
    defaultWidth: 640,
    edge: 'left',
  });

  if (items.length === 0) return null;

  if (compact) {
    return (
      <Drawer open onClose={onCloseAll} side="right" label="右侧预览面板">
        <RightDockContent
          items={items}
          activeId={activeId}
          dragging={false}
          onSelect={onSelect}
          onCloseItem={onCloseItem}
          onCloseAll={onCloseAll}
        />
      </Drawer>
    );
  }

  return (
    <aside
      data-testid="right-dock-pane"
      style={{ width }}
      className="surface panel relative flex h-full shrink-0 flex-col border-l"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整右侧栏宽度"
        title="拖拽调整宽度（双击恢复默认）"
        {...handleProps}
        className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize select-none transition-colors ${
          dragging ? 'bg-accent/60' : 'hover:bg-accent/40'
        }`}
      />
      <RightDockContent
        items={items}
        activeId={activeId}
        dragging={dragging}
        onSelect={onSelect}
        onCloseItem={onCloseItem}
        onCloseAll={onCloseAll}
      />
    </aside>
  );
}
