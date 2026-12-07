import { activeTaskCount } from '@nopear/core';
import type { BackgroundTask, ListeningPort, PreviewEntry } from '@nopear/protocol';
import { TasksPanel } from './TasksPanel';
import { FilesPanel } from './FilesPanel';
import { PortsPanel } from './PortsPanel';
import { Icon } from './Icons';
import { Drawer } from './Drawer';
import { useIsCompact } from '../lib/useMediaQuery';

export type SidePanelTab = 'tasks' | 'files' | 'ports';

export function SidePanel({
  workerId, sessionId, tasks, offline = false, portCount = 0, onPreviewsChange, tab, onTab, onClose,
}: {
  workerId: string; sessionId: string; tasks: BackgroundTask[]; offline?: boolean; portCount?: number;
  onPreviewsChange?: (previews: PreviewEntry[], listening: ListeningPort[]) => void;
  tab: SidePanelTab; onTab: (t: SidePanelTab) => void; onClose: () => void;
}) {
  const compact = useIsCompact();
  const running = activeTaskCount(tasks);
  const t = (k: SidePanelTab, label: string) => (
    <button role="tab" aria-selected={tab === k} onClick={() => onTab(k)}
      className={`border-b-2 px-2.5 py-2.5 text-xs ${tab === k ? 'border-ink font-medium text-ink' : 'border-transparent text-subtle hover:text-ink'}`}>{label}</button>
  );
  const body = (
    <>
      <div className="panel flex items-center gap-2 border-b px-2" role="tablist">
        {t('files', '文件')}{t('tasks', `后台任务${running ? ` · ${running}` : ''}`)}{t('ports', `端口${portCount ? ` · ${portCount}` : ''}`)}
        <button className="btn-icon ml-auto h-8 w-8 md:h-7 md:w-7" title="关闭侧栏" aria-label="关闭侧栏" onClick={onClose}><Icon name="x" size={14} /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'tasks' ? <TasksPanel workerId={workerId} sessionId={sessionId} tasks={tasks} />
          : tab === 'ports' ? <PortsPanel workerId={workerId} offline={offline} onPreviewsChange={onPreviewsChange} />
          : <FilesPanel workerId={workerId} sessionId={sessionId} />}
      </div>
    </>
  );

  if (compact) {
    return (
      <Drawer open onClose={onClose} side="right" label="会话侧栏" widthClass="w-[min(92vw,360px)]">
        {body}
      </Drawer>
    );
  }
  return (
    <aside className="surface panel flex w-80 shrink-0 flex-col border-l">
      {body}
    </aside>
  );
}
