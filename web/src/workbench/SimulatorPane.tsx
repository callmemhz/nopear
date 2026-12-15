import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engine } from '../engine';
import { Spinner } from '../components/Icons';
import { SelectMenu, type SelectOption } from '../components/SelectMenu';
import {
  getDesktopBridge,
  type SimulatorDeviceInfo,
  type SimulatorFrameSnapshot,
} from '../lib/desktop';
import { reportError } from '../routes/root';
import {
  collectLeaves,
  getActiveTab,
  resolveChatTargetLeaf,
  useWorkbench,
  type SessionRef,
} from './splitTree';

function findCompanionSession(): SessionRef | null {
  const st = useWorkbench.getState();
  const preferred = resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
  const preferredActive = getActiveTab(preferred);
  if (preferredActive?.session) return preferredActive.session;

  for (const leaf of collectLeaves(st.root)) {
    const active = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0];
    if (active?.session) return active.session;
  }
  for (const leaf of collectLeaves(st.root)) {
    for (const tab of leaf.tabs) {
      if (tab.session) return tab.session;
    }
  }
  return null;
}

export function SimulatorPane({
  tabId,
  udid,
  onFocusPane,
}: {
  tabId: string;
  udid?: string;
  onFocusPane?: () => void;
}) {
  const bridge = getDesktopBridge();
  const sim = bridge?.simulator;
  const updateSimulatorTab = useWorkbench((s) => s.updateSimulatorTab);

  const [devices, setDevices] = useState<SimulatorDeviceInfo[]>([]);
  const [selectedUdid, setSelectedUdid] = useState<string>(udid ?? '');
  const [loadingDevices, setLoadingDevices] = useState(true);
  const [booting, setBooting] = useState(false);
  const [live, setLive] = useState(true);
  const [frame, setFrame] = useState<SimulatorFrameSnapshot | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [sendingShot, setSendingShot] = useState(false);
  const [urlBarOpen, setUrlBarOpen] = useState(false);
  const [deepLinkUrl, setDeepLinkUrl] = useState('');
  const [appearance, setAppearance] = useState<'light' | 'dark'>('light');

  const selectedUdidRef = useRef(selectedUdid);
  selectedUdidRef.current = selectedUdid;

  const refreshDevices = useCallback(async () => {
    if (!sim) {
      setLoadingDevices(false);
      return [];
    }
    try {
      const list = await sim.listDevices();
      setDevices(list);
      const cur = selectedUdidRef.current;
      const existing = cur ? list.find((d) => d.udid === cur) : undefined;
      const fallback =
        list.find((d) => d.state === 'Booted') ??
        list.find((d) => /iPhone/i.test(d.name)) ??
        list[0];
      const chosen = existing ?? fallback;
      if (chosen && chosen.udid !== cur) {
        setSelectedUdid(chosen.udid);
        updateSimulatorTab(tabId, { udid: chosen.udid, deviceName: chosen.name });
      } else if (chosen) {
        updateSimulatorTab(tabId, { udid: chosen.udid, deviceName: chosen.name });
      }
      return list;
    } catch {
      return [];
    } finally {
      setLoadingDevices(false);
    }
  }, [sim, tabId, updateSimulatorTab]);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.udid === selectedUdid) ?? devices[0],
    [devices, selectedUdid],
  );
  const isBooted = selectedDevice?.state === 'Booted';

  const pullFrameOnce = useCallback(
    async (targetUdid?: string) => {
      if (!sim) return null;
      const effectiveUdid = targetUdid ?? selectedUdidRef.current;
      if (!effectiveUdid) return null;
      setCapturing(true);
      try {
        const snap = await sim.captureFrame(effectiveUdid);
        if (snap) {
          setFrame(snap);
        }
        return snap;
      } finally {
        setCapturing(false);
      }
    },
    [sim],
  );

  // Live screen polling (~450ms between frames when active & visible)
  useEffect(() => {
    if (!sim || !live || !isBooted || !selectedDevice?.udid) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const loop = async () => {
      if (cancelled) return;
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        const snap = await sim.captureFrame(selectedDevice.udid).catch(() => null);
        if (!cancelled && snap) {
          setFrame(snap);
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => void loop(), 450);
      }
    };

    void loop();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sim, live, isBooted, selectedDevice?.udid]);

  const handleSelectDevice = (nextUdid: string) => {
    setSelectedUdid(nextUdid);
    setFrame(null);
    const hit = devices.find((d) => d.udid === nextUdid);
    updateSimulatorTab(tabId, { udid: nextUdid, deviceName: hit?.name });
    if (hit?.state === 'Booted') {
      void pullFrameOnce(nextUdid);
    }
  };

  const handleBoot = async () => {
    if (!sim || !selectedDevice) return;
    setBooting(true);
    try {
      await sim.bootDevice(selectedDevice.udid);
      await refreshDevices();
      await pullFrameOnce(selectedDevice.udid);
    } catch (e) {
      reportError(e);
    } finally {
      setBooting(false);
    }
  };

  const handleShutdown = async () => {
    if (!sim || !selectedDevice) return;
    setBooting(true);
    try {
      await sim.shutdownDevice(selectedDevice.udid);
      setFrame(null);
      await refreshDevices();
    } catch (e) {
      reportError(e);
    } finally {
      setBooting(false);
    }
  };

  const handleToggleAppearance = async () => {
    if (!sim || !selectedDevice || !isBooted) return;
    const next = appearance === 'light' ? 'dark' : 'light';
    setAppearance(next);
    try {
      await sim.setAppearance(selectedDevice.udid, next);
      setTimeout(() => void pullFrameOnce(selectedDevice.udid), 220);
    } catch (e) {
      reportError(e);
    }
  };

  const handleOpenDeepLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sim || !selectedDevice || !deepLinkUrl.trim()) return;
    try {
      if (!isBooted) {
        await sim.bootDevice(selectedDevice.udid);
        await refreshDevices();
      }
      await sim.openUrl(selectedDevice.udid, deepLinkUrl.trim());
      setTimeout(() => void pullFrameOnce(selectedDevice.udid), 350);
    } catch (err) {
      reportError(err);
    }
  };

  const sendScreenshotToChat = async () => {
    if (!sim) return;
    const companion = findCompanionSession();
    if (!companion) {
      reportError(new Error('请先在相邻面板打开一个聊天会话，模拟器截图将自动发送过去'));
      return;
    }
    setSendingShot(true);
    try {
      const snap = (await pullFrameOnce(selectedDevice?.udid)) ?? frame;
      if (!snap) throw new Error('当前模拟器尚未输出画面，请先启动模拟器');
      const base64 = snap.dataUrl.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      await engine.send(
        companion.workerId,
        companion.sessionId,
        `这是 iOS 模拟器当前画面截图（${snap.deviceName}）`,
        {
          attachments: [
            {
              kind: 'image',
              name: 'ios-simulator.jpg',
              mediaType: 'image/jpeg',
              dataBase64: base64,
            },
          ],
        },
      );
    } catch (e) {
      reportError(e);
    } finally {
      setSendingShot(false);
    }
  };

  const deviceOptions = useMemo<SelectOption[]>(
    () =>
      devices.map((d) => ({
        value: d.udid,
        label: `${d.state === 'Booted' ? '🟢 ' : ''}${d.name}`,
        description: `${d.runtime} · ${d.state === 'Booted' ? '运行中' : '已关机'}`,
      })),
    [devices],
  );

  if (!sim) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-[13px] text-subtle">
        iOS 模拟器面板仅在 macOS 桌面客户端（已安装 Xcode Simulator）中可用。
      </div>
    );
  }

  return (
    <div
      data-testid="simulator-pane"
      onMouseDownCapture={() => onFocusPane?.()}
      className="flex h-full min-h-0 w-full flex-col bg-app"
    >
      {/* Compact 40px Simulator Control Toolbar */}
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line bg-panel px-2.5">
        <div className="min-w-0 flex-1">
          {deviceOptions.length > 0 ? (
            <SelectMenu
              variant="chip"
              searchable={deviceOptions.length > 8}
              searchPlaceholder="搜索 iPhone / iPad 机型…"
              title="选择 iOS 模拟器设备"
              aria-label="选择 iOS 模拟器设备"
              value={selectedDevice?.udid ?? ''}
              options={deviceOptions}
              onChange={handleSelectDevice}
            />
          ) : (
            <span className="text-[12px] text-subtle">
              {loadingDevices ? '正在读取 Xcode 模拟器…' : '未检测到可用 iOS 模拟器'}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            void refreshDevices();
            if (isBooted) void pullFrameOnce(selectedDevice?.udid);
          }}
          title="刷新设备与画面"
          className="btn-icon h-7 w-7"
        >
          <span className={`text-xs leading-none ${capturing ? 'animate-spin' : ''}`}>↻</span>
        </button>

        {isBooted && (
          <>
            <button
              type="button"
              onClick={() => setLive((v) => !v)}
              title={live ? '实时画面同步中（点击暂停）' : '画面已暂停（点击恢复实时同步）'}
              className={`flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors ${
                live
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-hover text-subtle hover:text-ink'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  live ? 'animate-pulse bg-emerald-500' : 'bg-zinc-400'
                }`}
              />
              {live ? '实时' : '已暂停'}
            </button>

            <button
              type="button"
              onClick={() => void handleToggleAppearance()}
              title="切换模拟器浅色 / 深色外观"
              className="btn-icon h-7 w-7 text-[12px]"
            >
              {appearance === 'dark' ? '🌙' : '☀️'}
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => setUrlBarOpen((v) => !v)}
          title="向模拟器发送 URL / Deep Link (simctl openurl)"
          className={`rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
            urlBarOpen ? 'bg-accent/15 text-accent' : 'text-subtle hover:bg-hover hover:text-ink'
          }`}
        >
          🔗 URL
        </button>

        <button
          type="button"
          disabled={!isBooted || sendingShot}
          onClick={() => void sendScreenshotToChat()}
          title="截取当前模拟器画面并发送到左侧/相邻会话"
          className="rounded-md px-2 py-1 text-[11.5px] font-medium text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-35"
        >
          {sendingShot ? '发送中…' : '📸 发到会话'}
        </button>

        <button
          type="button"
          onClick={() => void sim.revealNativeApp(selectedDevice?.udid).catch(reportError)}
          title="唤起原生 Simulator.app 窗口进行触控/键盘交互"
          className="rounded-md px-1.5 py-1 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          ↗ 交互
        </button>
      </div>

      {/* Collapsible URL / Deep Link Launcher Bar */}
      {urlBarOpen && (
        <form
          onSubmit={(e) => void handleOpenDeepLink(e)}
          className="flex shrink-0 items-center gap-1.5 border-b border-line bg-side/60 px-2.5 py-1.5"
        >
          <input
            type="text"
            value={deepLinkUrl}
            onChange={(e) => setDeepLinkUrl(e.target.value)}
            placeholder="输入 http://localhost:5173 或 exp:// / nopear:// 深链在模拟器中打开…"
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-app px-2.5 font-mono text-[11.5px] text-ink outline-none focus:border-accent"
          />
          <button
            type="submit"
            disabled={!deepLinkUrl.trim()}
            className="h-7 shrink-0 rounded-md bg-accent px-2.5 text-[11.5px] font-medium text-white disabled:opacity-40"
          >
            打开
          </button>
        </form>
      )}

      {/* Simulator Screen Stage */}
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-zinc-950/5 p-3 dark:bg-black/35">
        {loadingDevices ? (
          <div className="flex items-center gap-2 text-[13px] text-subtle">
            <Spinner className="text-accent" />
            <span>正在扫描可用 iOS 模拟器…</span>
          </div>
        ) : !selectedDevice ? (
          <div className="max-w-xs text-center text-[13px] text-subtle">
            <div className="mb-2 text-3xl">📱</div>
            <p>未找到已安装的 Xcode iOS Simulator Runtime。</p>
            <p className="mt-1 text-[11.5px] text-faint">
              请在 Xcode → Settings → Components 中安装 iOS Simulator。
            </p>
          </div>
        ) : !isBooted ? (
          <div className="flex max-w-xs flex-col items-center rounded-2xl border border-line bg-elev px-6 py-7 text-center shadow-sm">
            <div className="mb-2 text-3xl">📱</div>
            <div className="text-[14px] font-semibold text-ink">{selectedDevice.name}</div>
            <div className="mt-0.5 text-[12px] text-subtle">{selectedDevice.runtime} · 已关机</div>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                disabled={booting}
                onClick={() => void handleBoot()}
                className="btn-primary px-4 py-1.5 text-[12.5px]"
              >
                {booting ? '正在启动…' : '启动模拟器'}
              </button>
              <button
                type="button"
                onClick={() => void sim.revealNativeApp(selectedDevice.udid).catch(reportError)}
                className="btn-ghost px-2.5 py-1.5 text-[12px]"
              >
                打开 Simulator.app
              </button>
            </div>
          </div>
        ) : frame ? (
          <div className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden">
            {/* Proportional iOS Bezel Frame */}
            <div className="relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-[34px] border-[6px] border-zinc-900 bg-black shadow-[0_18px_44px_rgba(0,0,0,0.32)] ring-1 ring-white/15">
              <img
                src={frame.dataUrl}
                alt={frame.deviceName}
                draggable={false}
                onDoubleClick={() => void sim.revealNativeApp(selectedDevice.udid).catch(reportError)}
                title="双击唤起原生 Simulator.app 进行触控操作"
                className="max-h-[calc(100vh-145px)] w-auto max-w-full select-none object-contain"
              />
            </div>

            {/* Subtle Footer Bar */}
            <div className="mt-2 flex shrink-0 items-center gap-2 text-[11px] text-faint">
              <span>
                {selectedDevice.name} · {selectedDevice.runtime}
              </span>
              <span>·</span>
              <button
                type="button"
                onClick={() => void sim.revealNativeApp(selectedDevice.udid).catch(reportError)}
                className="hover:text-ink hover:underline"
              >
                唤起触控窗口
              </button>
              <span>·</span>
              <button
                type="button"
                disabled={booting}
                onClick={() => void handleShutdown()}
                className="text-red-500/80 hover:text-red-500 hover:underline"
              >
                关机
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 text-[13px] text-subtle">
            <Spinner className="text-accent" />
            <span>正在捕获 {selectedDevice.name} 屏幕画面…</span>
          </div>
        )}
      </div>
    </div>
  );
}
