import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AsrModelStatus } from '@nopear/protocol';
import { formatModelBytes, SENSEVOICE_SMALL_TOTAL_APPROX_BYTES } from '@nopear/core';
import { useEngine } from '../engine';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { clearAsrModel, getAsrStatus, prepareAsrModel } from '../lib/voiceInput';
import { reportError } from '../routes/root';
import { Icon, Spinner } from './Icons';
import { SelectMenu, type SelectOption } from './SelectMenu';

export function LocalAsrSection() {
  const desktop = isDesktopApp() && Boolean(getDesktopBridge()?.asr);
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const online = useMemo(
    () =>
      Object.values(machines)
        .filter((m) => m.online && conn[m.workerId] !== 'offline')
        .sort((a, b) => (a.label || a.workerId).localeCompare(b.label || b.workerId)),
    [machines, conn],
  );
  const [workerId, setWorkerId] = useState(() => online[0]?.workerId ?? '');
  const selectedWorker = desktop
    ? undefined
    : online.some((m) => m.workerId === workerId)
      ? workerId
      : online[0]?.workerId;

  const [status, setStatus] = useState<AsrModelStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!desktop && !selectedWorker) {
      setStatus(null);
      return;
    }
    try {
      const next = await getAsrStatus(selectedWorker);
      setStatus(next);
    } catch {
      // Ignore transient offline error
    }
  }, [desktop, selectedWorker]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const desktopAsr = getDesktopBridge()?.asr;
    if (!desktopAsr) return;
    return desktopAsr.onStatusChange((st) => setStatus(st));
  }, []);

  const handlePrepare = async () => {
    setBusy(true);
    try {
      const next = await prepareAsrModel(selectedWorker);
      setStatus(next);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    if (!confirm('确认清理本地 SenseVoice Small 模型文件？下次使用语音输入时会自动重新下载。')) {
      return;
    }
    setBusy(true);
    try {
      const next = await clearAsrModel(selectedWorker);
      setStatus(next);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const approxSize = formatModelBytes(status?.sizeBytes ?? SENSEVOICE_SMALL_TOTAL_APPROX_BYTES);
  const isDownloading = Boolean(status?.downloading) || (busy && !status?.ready);

  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">本地语音输入（SenseVoice Small）</span>
            <span className="chip">
              {status?.ready
                ? `已就绪 · ${approxSize}`
                : isDownloading
                  ? `下载中 ${status?.progressPct ?? 0}%`
                  : `未下载 · 约 ${approxSize}`}
            </span>
          </div>
          <p className="muted text-xs">
            使用量化版 SenseVoice Small（int8）在{desktop ? '本机客户端' : '所选机器'}本地离线完成中/英/粤/日/韩语音转文字，音频不经过任何第三方云服务。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {!desktop && online.length > 1 && (
            <SelectMenu
              variant="ghost"
              className="h-8 text-xs"
              aria-label="语音模型机器"
              value={selectedWorker ?? ''}
              options={online.map(
                (m): SelectOption => ({
                  value: m.workerId,
                  label: m.label || m.workerId,
                  dot: 'online',
                }),
              )}
              onChange={setWorkerId}
            />
          )}

          {status?.ready ? (
            <button
              type="button"
              className="btn-ghost text-xs text-subtle hover:text-red-500"
              disabled={busy}
              onClick={() => void handleClear()}
            >
              <Icon name="trash" size={14} />
              清理缓存
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary text-xs"
              disabled={isDownloading || (!desktop && !selectedWorker)}
              onClick={() => void handlePrepare()}
            >
              {isDownloading ? (
                <>
                  <Spinner className="text-white" />
                  <span>下载中 {status?.progressPct ?? 0}%…</span>
                </>
              ) : (
                '下载本地模型'
              )}
            </button>
          )}
        </div>
      </div>

      {isDownloading && (
        <div className="space-y-1">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-active">
            <div
              className="h-full rounded-full bg-accent transition-all"
              style={{ width: `${Math.max(3, Math.min(100, status?.progressPct ?? 0))}%` }}
            />
          </div>
          {status?.downloadedBytes !== undefined && status?.totalBytes ? (
            <div className="muted text-[11px]">
              {formatModelBytes(status.downloadedBytes)} / {formatModelBytes(status.totalBytes)}
            </div>
          ) : null}
        </div>
      )}

      {status?.error && <p className="text-xs text-red-500">{status.error}</p>}
    </section>
  );
}
