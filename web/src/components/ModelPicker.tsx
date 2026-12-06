import { Fragment, useMemo, useState } from 'react';
import { THINKING_LEVELS, type AgentRuntime, type ApprovalMode, type ModelInfo, type ThinkingLevel } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { reportError } from '../routes/root';

const THINKING_LABEL: Record<ThinkingLevel, string> = { off: '关闭', minimal: '极少', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最大' };

const RUNTIME_THINKING_LEVELS: Record<AgentRuntime, readonly ThinkingLevel[]> = {
  pi: THINKING_LEVELS,
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high', 'xhigh'],
  codex: ['low', 'medium', 'high', 'xhigh'],
  grok: ['low', 'medium', 'high', 'xhigh'],
};

const RUNTIME_APPROVAL_OPTIONS: Partial<Record<AgentRuntime, ReadonlyArray<{ id: ApprovalMode; label: string }>>> = {
  agy: [
    { id: 'yolo', label: 'Turbo' },
    { id: 'autoEdits', label: '自动改文件' },
    { id: 'ask', label: '每次确认' },
    { id: 'plan', label: 'Plan' },
  ],
  claude: [
    { id: 'yolo', label: 'Bypass' },
    { id: 'autoEdits', label: 'Auto Edits' },
    { id: 'ask', label: '每次确认' },
    { id: 'plan', label: 'Plan' },
  ],
  codex: [
    { id: 'yolo', label: 'Full Access' },
    { id: 'autoEdits', label: 'Agent' },
    { id: 'ask', label: '工作区' },
    { id: 'plan', label: '只读' },
  ],
  grok: [
    { id: 'yolo', label: 'Always Approve' },
    { id: 'ask', label: '每次确认' },
  ],
};

const PROVIDER_GROUP_LABEL: Record<string, string> = {
  'openrouter-free': 'OpenRouter Free',
};

function groupModels(models: readonly ModelInfo[]): Array<{ group: string | null; items: ModelInfo[] }> {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const slash = m.id.indexOf('/');
    const provider = slash > 0 ? m.id.slice(0, slash) : '';
    const arr = groups.get(provider);
    if (arr) arr.push(m);
    else groups.set(provider, [m]);
  }
  if (groups.size === 1) {
    const [provider, items] = [...groups.entries()][0]!;
    const label = PROVIDER_GROUP_LABEL[provider] ?? null;
    return [{ group: label, items }];
  }
  return [...groups.entries()].map(([provider, items]) => ({
    group: PROVIDER_GROUP_LABEL[provider] ?? (provider || '其他'),
    items,
  }));
}

export function ModelPicker({ workerId, runtime = 'pi', model, thinking, approvalMode = 'yolo', onChange, onRuntimeChange, onApprovalChange, disabled, compact }: {
  workerId: string; runtime?: AgentRuntime; model: string; thinking: ThinkingLevel; approvalMode?: ApprovalMode;
  onChange: (v: { model: string; thinking: ThinkingLevel }) => void;
  onRuntimeChange?: (runtime: AgentRuntime, defaultModel?: string) => void;
  onApprovalChange?: (mode: ApprovalMode) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const info = useEngine((s) => s.workerInfo[workerId]);
  const rtInfo = info?.runtimes?.find((r) => r.id === runtime);
  const models = rtInfo ? rtInfo.models : (runtime === 'pi' ? (info?.models ?? []) : []);
  const thinkingLevels = RUNTIME_THINKING_LEVELS[runtime] ?? THINKING_LEVELS;
  const effectiveThinking = thinkingLevels.includes(thinking) ? thinking : (thinkingLevels.includes('high') ? 'high' : thinkingLevels[0]!);
  const approvalOptions = onApprovalChange ? RUNTIME_APPROVAL_OPTIONS[runtime] : undefined;
  const effectiveApproval = approvalOptions?.some((o) => o.id === approvalMode) ? approvalMode : (approvalOptions?.[0]?.id ?? 'yolo');
  const [syncing, setSyncing] = useState(false);
  const grouped = useMemo(() => (runtime === 'pi' ? groupModels(models) : [{ group: null, items: models }]), [models, runtime]);
  const cliRuntimes = onRuntimeChange && runtime !== 'pi'
    ? (info?.runtimes?.filter((r) => r.id !== 'pi') ?? [])
    : [];
  // compact = borderless ghost selects for the composer toolbar
  const cls = compact
    ? 'h-8 md:h-7 max-w-[132px] sm:max-w-44 cursor-pointer truncate rounded-md bg-transparent px-1.5 text-[12.5px] text-subtle outline-none hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50'
    : 'input';

  const syncOpenRouter = async () => {
    if (syncing || !workerId) return;
    setSyncing(true);
    try {
      await engine.syncOpenRouterModels(workerId);
    } catch (e) {
      reportError(e);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className={`flex min-w-0 flex-wrap items-center ${compact ? 'gap-0.5' : 'gap-2'}`}>
      {cliRuntimes.length > 0 && (
        <select
          className={cls}
          value={runtime}
          disabled={disabled}
          title={disabled ? '运行中无法切换引擎' : '切换 Agent 引擎'}
          onChange={(e) => {
            const next = e.target.value as AgentRuntime;
            const nextInfo = cliRuntimes.find((r) => r.id === next);
            onRuntimeChange?.(next, nextInfo?.defaultModel);
          }}
        >
          {cliRuntimes.map((r) => (
            <option key={r.id} value={r.id} disabled={!r.available && r.id !== runtime}>
              {r.name}{r.available ? '' : '（未安装）'}
            </option>
          ))}
        </select>
      )}
      <select className={cls} value={model} disabled={disabled} onChange={(e) => onChange({ model: e.target.value, thinking })} title="模型">
        {!models.some((m) => m.id === model) && model && <option value={model}>{model}</option>}
        {grouped.map((g, i) =>
          g.group ? (
            <optgroup key={g.group} label={g.group}>
              {g.items.map((m) => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
            </optgroup>
          ) : (
            <Fragment key={i}>
              {g.items.map((m) => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
            </Fragment>
          ),
        )}
      </select>
      {runtime === 'pi' && (
        <button
          type="button"
          className={compact
            ? 'grid h-7 w-7 shrink-0 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink disabled:opacity-40'
            : 'btn-ghost shrink-0 px-2 py-1 text-xs'}
          disabled={disabled || syncing}
          title="同步 OpenRouter 免费模型"
          aria-label="同步 OpenRouter 免费模型"
          onClick={() => void syncOpenRouter()}
        >
          <span className={syncing ? 'inline-block animate-spin' : ''}>↻</span>
        </button>
      )}
      <select className={cls} value={effectiveThinking} disabled={disabled} onChange={(e) => onChange({ model, thinking: e.target.value as ThinkingLevel })} title="思考强度">
        {thinkingLevels.map((t) => <option key={t} value={t}>思考 · {THINKING_LABEL[t]}</option>)}
      </select>
      {approvalOptions && (
        <select
          className={cls}
          value={effectiveApproval}
          disabled={disabled}
          onChange={(e) => onApprovalChange?.(e.target.value as ApprovalMode)}
          title="执行权限模式"
        >
          {approvalOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      )}
    </div>
  );
}
