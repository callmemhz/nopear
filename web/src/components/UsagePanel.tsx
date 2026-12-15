import { useCallback, useEffect, useMemo, useState } from 'react';
import type { QuotaItem, RuntimeQuota, WorkerUsageResult } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { relativeTime } from '../lib/format';
import { SelectMenu } from './SelectMenu';

function barTone(remainingPct: number): string {
  if (remainingPct <= 15) return 'bg-red-500';
  if (remainingPct <= 35) return 'bg-amber-500';
  return 'bg-emerald-500';
}

function QuotaRow({ item }: { item: QuotaItem }) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <div className="min-w-0 truncate">
          <span className="font-medium text-ink">{item.group}</span>
          <span className="muted"> · {item.label}</span>
        </div>
        <span className="shrink-0 font-mono text-[12px] font-semibold tabular-nums text-ink">
          剩余 {item.remainingPct}%
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-active">
        <div
          className={`h-full rounded-full transition-all ${barTone(item.remainingPct)}`}
          style={{ width: `${Math.max(0, Math.min(100, item.remainingPct))}%` }}
        />
      </div>
      {item.resetsAt && (
        <div className="muted text-[11px]">重置：{item.resetsAt}</div>
      )}
    </div>
  );
}

function RuntimeCard({ rt }: { rt: RuntimeQuota }) {
  const badge =
    rt.status === 'unavailable' ? '未安装'
      : rt.status === 'error' ? '查询失败'
        : rt.billingMode === 'api' ? 'API 计费'
          : '订阅额度';
  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-medium">{rt.name}</div>
        <span className="chip">{badge}</span>
      </div>
      {rt.items.length > 0 ? (
        <div className="space-y-3">
          {rt.items.map((item, idx) => <QuotaRow key={`${item.group}-${item.label}-${idx}`} item={item} />)}
        </div>
      ) : (
        <p className="muted text-xs">{rt.note || '暂无配额信息'}</p>
      )}
    </div>
  );
}

/** Agent quota panel: probes `agy usage` and Claude Code `/usage` on an online worker. */
export function UsagePanel() {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const online = useMemo(
    () => Object.values(machines)
      .filter((m) => m.online && conn[m.workerId] !== 'offline')
      .sort((a, b) => (a.label || a.workerId).localeCompare(b.label || b.workerId)),
    [machines, conn],
  );
  const [workerId, setWorkerId] = useState(() => online[0]?.workerId ?? '');
  const selected = online.some((m) => m.workerId === workerId) ? workerId : (online[0]?.workerId ?? '');

  const [data, setData] = useState<WorkerUsageResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (targetWorker: string, refresh: boolean) => {
    if (!targetWorker) return;
    setLoading(true);
    setErr(null);
    try {
      const res = await engine.getWorkerUsage(targetWorker, refresh);
      setData(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selected) { setData(null); return; }
    void load(selected, false);
  }, [selected, load]);

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">Agent 额度</h2>
          <p className="muted mt-0.5 text-xs">
            实时查询 Antigravity（<code className="font-mono">agy usage</code>）、Claude Code（<code className="font-mono">/usage</code>）与 Codex 账号剩余配额，并同步可用模型。
          </p>
        </div>
        {online.length > 1 && (
          <SelectMenu
            aria-label="查询额度的机器"
            title="查询额度的机器"
            className="w-40"
            leadingDot="online"
            value={selected}
            options={online.map((m) => ({ value: m.workerId, label: m.label || m.workerId, dot: 'online' as const }))}
            onChange={setWorkerId}
          />
        )}
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={!selected || loading}
          onClick={() => void load(selected, true)}
        >
          {loading ? '同步中…' : '刷新额度与模型'}
        </button>
      </div>

      {!selected ? (
        <div className="card p-4 text-xs text-subtle">当前没有在线的机器，无法查询额度。</div>
      ) : err ? (
        <div className="card p-4 text-xs text-red-600 dark:text-red-400">查询失败：{err}</div>
      ) : !data && loading ? (
        <div className="card p-4 text-xs text-subtle">正在从机器查询额度（Claude Code `/usage` 约需 5–8 秒）…</div>
      ) : data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.runtimes.map((rt) => <RuntimeCard key={rt.runtime} rt={rt} />)}
          </div>
          <div className="muted text-right text-[11px]">更新于 {relativeTime(data.checkedAt)}</div>
        </>
      ) : null}
    </section>
  );
}
