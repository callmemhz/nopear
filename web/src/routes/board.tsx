import { useMemo, useRef, useState, type DragEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { canDropOn, dropPatch, groupBoard, type BoardColumns, type MachineConn } from '@nopear/core';
import type { Card, CardMoveState, CardState, Machine, Project } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { NO_PROJECT } from '../components/SessionList';
import { PageHeader } from '../components/PageHeader';
import { SelectMenu } from '../components/SelectMenu';
import { reportError } from './root';


interface Column {
  key: string;            // data-column: 'inbox' | 'queued:<workerId>' | 'running' | 'review' | 'done'
  title: string;
  state: CardState;
  workerId: string | null;
  cards: Card[];          // visible (filtered) cards
  all: Card[];            // unfiltered column (end-of-column order is computed over it)
  offline: boolean;
}

function columns(view: BoardColumns, full: BoardColumns, machines: Record<string, Machine>, conn: Record<string, MachineConn>): Column[] {
  const workers = Object.values(machines).sort((a, b) => (a.label || a.workerId).localeCompare(b.label || b.workerId)).map((m) => m.workerId);
  for (const w of Object.keys(full.queued)) if (!workers.includes(w)) workers.push(w); // queued to a machine we don't list
  const simple = (state: 'inbox' | 'running' | 'review' | 'done', title: string): Column =>
    ({ key: state, title, state, workerId: null, cards: view[state], all: full[state], offline: false });
  return [
    simple('inbox', '收件箱'),
    ...workers.map((w): Column => {
      const m = machines[w];
      return {
        key: `queued:${w}`, title: `待开始 · ${m?.label || w}`, state: 'queued', workerId: w,
        cards: view.queued[w] ?? [], all: full.queued[w] ?? [], offline: !m?.online || conn[w] === 'offline',
      };
    }),
    simple('running', '进行中'),
    simple('review', '待验收'),
    simple('done', '完成'),
  ];
}

/** Order for a card dropped into `col`: before `before` (between its visible neighbours) or at the end (last + 1). */
function dropOrder(col: Column, cardId: string, before?: Card): number | undefined {
  if (before) {
    const visible = col.cards.filter((c) => c.id !== cardId);
    const prev = visible[visible.indexOf(before) - 1];
    return prev ? (prev.order + before.order) / 2 : before.order - 1;
  }
  const last = col.all.filter((c) => c.id !== cardId).at(-1);
  return last ? last.order + 1 : undefined; // empty column: server appends
}

function CardItem({ c, projects, machines, moveTargets, currentColKey, onMove, onDragStart, onDragEnd, onDragOver, onDrop }: {
  c: Card; projects: Record<string, Project>; machines: Record<string, Machine>;
  moveTargets: Column[]; currentColKey: string; onMove: (cardId: string, col: Column) => void;
  onDragStart: (e: DragEvent, id: string) => void; onDragEnd: () => void;
  onDragOver: (e: DragEvent) => void; onDrop: (e: DragEvent) => void;
}) {
  const project = c.projectId ? projects[c.projectId] : undefined;
  const remove = () => {
    const note = c.state === 'running' ? '（执行中的会话会被中断）' : '';
    if (!confirm(`删除卡片「${c.title}」？${note}`)) return;
    engine.deleteCard(c.id).catch(reportError);
  };
  return (
    <div data-card={c.id} draggable onDragStart={(e) => onDragStart(e, c.id)} onDragEnd={onDragEnd} onDragOver={onDragOver} onDrop={onDrop}
      className="card group block w-full cursor-grab p-3 md:p-2.5 text-left text-xs">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 text-[13px] md:text-xs font-medium">{c.title}</div>
        <button type="button" data-action="delete" title="删除卡片" aria-label="删除卡片" draggable={false} onClick={remove}
          className="muted shrink-0 hover:text-red-500 focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0">删除</button>
      </div>
      {c.body && <div className="muted mt-1 line-clamp-2 whitespace-pre-wrap">{c.body}</div>}
      <div className="muted mt-2 flex flex-wrap items-center gap-1.5">
        {project && <span className="chip">{project.name}</span>}
        {c.workerId && <span className="chip">{machines[c.workerId]?.label || c.workerId}</span>}
        {c.workerId && c.sessionId && (
          <Link to="/s/$workerId/$sessionId" params={{ workerId: c.workerId, sessionId: c.sessionId }} className="hover:underline" draggable={false}>会话 →</Link>
        )}
        <SelectMenu
          variant="ghost"
          aria-label="移动卡片到"
          title="移动卡片到"
          data-action="move"
          displayLabel="移动到…"
          searchable={false}
          value=""
          options={moveTargets
            .filter((t) => t.key !== currentColKey)
            .map((t) => ({
              value: t.key,
              label: `${t.title}${t.offline ? '（离线）' : ''}`,
              dot: t.workerId ? (t.offline ? ('offline' as const) : ('online' as const)) : undefined,
            }))}
          onChange={(val) => {
            const target = moveTargets.find((t) => t.key === val);
            if (target) onMove(c.id, target);
          }}
          className="ml-auto h-7 md:h-6 rounded-md border border-line bg-side px-1.5 text-[11px] text-subtle md:opacity-0 md:focus:opacity-100 md:aria-expanded:opacity-100 md:group-hover:opacity-100"
        />
      </div>
      {c.error && <div className="mt-1 text-red-500">{c.error}</div>}
    </div>
  );
}

export function BoardPage() {
  const cards = useEngine((s) => s.cards);
  const projects = useEngine((s) => s.projects);
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const [filter, setFilter] = useState(''); // '' = all, NO_PROJECT = cards without a project, else a project id
  const [activeCol, setActiveCol] = useState<string>('inbox');
  const dragging = useRef<string | null>(null);

  const cols = useMemo(() => {
    const list = Object.values(cards);
    const view = groupBoard(list, filter === '' ? undefined : filter === NO_PROJECT ? null : filter);
    return columns(view, groupBoard(list), machines, conn);
  }, [cards, filter, machines, conn]);
  const moveTargets = useMemo(() => cols.filter((c) => canDropOn(c.state)), [cols]);
  const projectList = useMemo(() => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)), [projects]);
  const selectedColKey = cols.some((c) => c.key === activeCol) ? activeCol : (cols[0]?.key ?? 'inbox');

  const moveCardTo = (id: string, col: Column, before?: Card) => {
    if (!canDropOn(col.state) || !cards[id] || id === before?.id) return;
    const patch = dropPatch(col.state as CardMoveState, col.workerId, dropOrder(col, id, before));
    engine.updateCard(id, patch).catch(reportError);
  };

  const onDragStart = (e: DragEvent, id: string) => {
    dragging.current = id;
    e.dataTransfer?.setData('text/plain', id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  };
  const onDragEnd = () => { dragging.current = null; };
  const onDragOver = (col: Column) => (e: DragEvent) => {
    if (!canDropOn(col.state)) return; // not calling preventDefault = drop not allowed
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  };
  const onDrop = (col: Column, before?: Card) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!canDropOn(col.state)) return;
    const id = e.dataTransfer?.getData('text/plain') || dragging.current;
    dragging.current = null;
    if (!id) return;
    moveCardTo(id, col, before);
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="看板"
        actions={
          <div className="flex items-center gap-2">
            <SelectMenu
              data-filter="project"
              aria-label="按项目筛选看板"
              title="按项目筛选看板"
              className="h-8 md:h-7 w-36 sm:w-48"
              value={filter}
              options={[
                { value: '', label: '全部项目' },
                { value: NO_PROJECT, label: '无项目' },
                ...projectList.map((p) => ({ value: p.id, label: p.name })),
              ]}
              onChange={setFilter}
            />
            <span className="muted hidden text-xs lg:inline">拖到某台机器的「待开始」列即由该机器执行</span>
          </div>
        }
      />
      {/* Mobile column switcher */}
      <div className="panel no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto border-b px-3 py-2 md:hidden" role="tablist" aria-label="看板列">
        {cols.map((col) => {
          const active = col.key === selectedColKey;
          return (
            <button
              key={col.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveCol(col.key)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                active ? 'bg-ink text-app' : 'bg-side text-subtle hover:text-ink'
              }`}
            >
              <span>{col.title}</span>
              <span className={active ? 'opacity-80' : 'text-faint'}>{col.cards.length}</span>
            </button>
          );
        })}
      </div>
      <div className="safe-bottom flex min-h-0 flex-1 gap-3 overflow-x-auto p-3 md:p-4">
        {cols.map((col) => (
          <div key={col.key} data-column={col.key} onDragOver={onDragOver(col)} onDrop={onDrop(col)}
            className={`surface panel flex-col rounded-lg border ${col.offline ? 'offline opacity-60' : ''} ${
              col.key === selectedColKey ? 'flex w-full md:w-64 md:shrink-0' : 'hidden md:flex md:w-64 md:shrink-0'
            }`}>
            <div className="flex items-center gap-2 px-3 py-2 text-xs font-medium">
              <h2 className="truncate">{col.title}</h2>
              <span className="muted">{col.cards.length}</span>
              {col.offline && <span className="muted">离线</span>}
            </div>
            <div className="min-h-0 flex-1 space-y-2 md:space-y-1.5 overflow-y-auto px-2 pb-2">
              {col.cards.length === 0 && (
                <div className="muted py-8 text-center text-xs md:hidden">这一列还没有卡片</div>
              )}
              {col.cards.map((c) => (
                <CardItem key={c.id} c={c} projects={projects} machines={machines}
                  moveTargets={moveTargets} currentColKey={col.key} onMove={moveCardTo}
                  onDragStart={onDragStart} onDragEnd={onDragEnd} onDragOver={onDragOver(col)} onDrop={onDrop(col, c)} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
