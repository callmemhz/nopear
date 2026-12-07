import { openRemoteBrowser, openRemotePreview, type InlinePreviewTarget } from '../lib/preview';
import { useResizable } from '../lib/useResizable';
import { Icon } from './Icons';

export function PreviewPane({
  target,
  onClose,
}: {
  target: InlinePreviewTarget;
  onClose: () => void;
}) {
  const { width, dragging, handleProps } = useResizable({
    storageKey: 'nopear:preview-pane-w',
    min: 360,
    max: 1280,
    defaultWidth: 640,
    edge: 'left',
  });

  const reload = () => {
    if (target.kind === 'browser') {
      void openRemoteBrowser(target.workerId);
    } else {
      void openRemotePreview(target.workerId, target.port, '/');
    }
  };

  const openInNewTab = () => {
    if (target.kind === 'browser') {
      void openRemoteBrowser(target.workerId, { newTab: true });
    } else {
      void openRemotePreview(target.workerId, target.port, '/', { newTab: true });
    }
  };

  return (
    <aside
      data-testid="preview-pane"
      style={{ width }}
      className="surface panel relative flex h-full shrink-0 flex-col border-l"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整预览宽度"
        title="拖拽调整宽度（双击恢复默认）"
        {...handleProps}
        className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize select-none transition-colors ${
          dragging ? 'bg-accent/60' : 'hover:bg-accent/40'
        }`}
      />
      <div className="panel flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <Icon name={target.kind === 'browser' ? 'monitor' : 'globe'} size={15} className="text-emerald-600 dark:text-emerald-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-ink" title={target.title}>{target.title}</div>
          <div className="muted truncate font-mono text-[10px]" title={target.origin}>
            {target.origin.replace(/^https?:\/\//, '')}
          </div>
        </div>
        <button
          type="button"
          className="btn-icon h-7 w-7"
          title="重新加载"
          aria-label="重新加载预览"
          onClick={reload}
        >
          <Icon name="refresh" size={14} />
        </button>
        <button
          type="button"
          className="btn-icon h-7 w-7"
          title="在新标签页打开"
          aria-label="在新标签页打开"
          onClick={openInNewTab}
        >
          <Icon name="externalLink" size={14} />
        </button>
        <button
          type="button"
          className="btn-icon h-7 w-7"
          title="关闭预览"
          aria-label="关闭预览"
          onClick={onClose}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="relative min-h-0 flex-1 bg-white">
        <iframe
          key={`${target.url}:${target.nonce}`}
          src={target.url}
          title={target.title}
          allow="clipboard-read; clipboard-write; fullscreen"
          className={`h-full w-full border-0 ${dragging ? 'pointer-events-none' : ''}`}
        />
      </div>
    </aside>
  );
}
