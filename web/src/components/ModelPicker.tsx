import { useMemo, useState } from 'react';
import {
  groupModels,
  RUNTIME_APPROVAL_OPTIONS,
  RUNTIME_THINKING_LEVELS,
  THINKING_LABEL,
} from '@nopear/core';
import { THINKING_LEVELS, type AgentRuntime, type ApprovalMode, type ThinkingLevel } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { reportError } from '../routes/root';
import { SelectMenu, type SelectOption } from './SelectMenu';

export function ModelPicker({
  workerId,
  runtime = 'pi',
  model,
  thinking,
  approvalMode = 'yolo',
  onChange,
  onRuntimeChange,
  onApprovalChange,
  disabled,
  approvalDisabled,
  compact,
}: {
  workerId: string;
  runtime?: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode?: ApprovalMode;
  onChange: (v: { model: string; thinking: ThinkingLevel }) => void;
  onRuntimeChange?: (runtime: AgentRuntime, defaultModel?: string) => void;
  onApprovalChange?: (mode: ApprovalMode) => void;
  disabled?: boolean;
  approvalDisabled?: boolean;
  compact?: boolean;
}) {
  const info = useEngine((s) => s.workerInfo[workerId]);
  const rtInfo = info?.runtimes?.find((r) => r.id === runtime);
  const models = rtInfo ? rtInfo.models : runtime === 'pi' ? (info?.models ?? []) : [];
  const thinkingLevels = RUNTIME_THINKING_LEVELS[runtime] ?? THINKING_LEVELS;
  const effectiveThinking = thinkingLevels.includes(thinking)
    ? thinking
    : thinkingLevels.includes('high')
      ? 'high'
      : thinkingLevels[0]!;
  const approvalOptions = onApprovalChange ? RUNTIME_APPROVAL_OPTIONS[runtime] : undefined;
  const effectiveApproval = approvalOptions?.some((o) => o.id === approvalMode)
    ? approvalMode
    : (approvalOptions?.[0]?.id ?? 'yolo');
  const [syncing, setSyncing] = useState(false);

  const modelOptions = useMemo<SelectOption[]>(() => {
    const grouped = runtime === 'pi' ? groupModels(models) : [{ group: null, items: models }];
    const out: SelectOption[] = [];
    if (model && !models.some((m) => m.id === model)) {
      out.push({ value: model, label: model });
    }
    for (const g of grouped) {
      for (const m of g.items) {
        out.push({
          value: m.id,
          label: m.name || m.id,
          hint: m.name && m.name !== m.id ? m.id : undefined,
          group: g.group,
        });
      }
    }
    return out;
  }, [models, model, runtime]);

  const cliRuntimes =
    onRuntimeChange && runtime !== 'pi' ? (info?.runtimes?.filter((r) => r.id !== 'pi') ?? []) : [];

  const runtimeOptions = useMemo<SelectOption[]>(
    () =>
      cliRuntimes.map((r) => ({
        value: r.id,
        label: `${r.name}${r.available ? '' : '（未安装）'}`,
        disabled: !r.available && r.id !== runtime,
      })),
    [cliRuntimes, runtime],
  );

  const thinkingOptions = useMemo<SelectOption[]>(
    () =>
      thinkingLevels.map((t) => ({
        value: t,
        label: `思考 · ${THINKING_LABEL[t]}`,
      })),
    [thinkingLevels],
  );

  const approvalMenuOptions = useMemo<SelectOption[]>(
    () =>
      (approvalOptions ?? []).map((o) => ({
        value: o.id,
        label: o.label,
      })),
    [approvalOptions],
  );

  const variant = compact ? 'ghost' : 'input';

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

  const syncButton =
    runtime === 'pi' ? (
      <button
        type="button"
        className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink disabled:opacity-40"
        disabled={disabled || syncing}
        title="同步 OpenRouter 免费模型"
        aria-label="同步 OpenRouter 免费模型"
        onClick={() => void syncOpenRouter()}
      >
        <span className={syncing ? 'inline-block animate-spin' : ''}>↻</span>
      </button>
    ) : undefined;

  return (
    <div className={`flex min-w-0 flex-wrap items-center ${compact ? 'gap-0.5' : 'gap-2'}`}>
      {cliRuntimes.length > 0 && (
        <SelectMenu
          variant={variant}
          value={runtime}
          options={runtimeOptions}
          disabled={disabled}
          searchable={false}
          title={disabled ? '运行中无法切换引擎' : '切换 Agent 引擎'}
          aria-label="切换 Agent 引擎"
          onChange={(nextVal) => {
            const next = nextVal as AgentRuntime;
            const nextInfo = cliRuntimes.find((r) => r.id === next);
            onRuntimeChange?.(next, nextInfo?.defaultModel);
          }}
        />
      )}

      <SelectMenu
        variant={variant}
        value={model}
        options={modelOptions}
        disabled={disabled}
        searchable={true}
        searchPlaceholder="搜索模型名称或 ID…"
        headerAction={syncButton}
        menuWidth={320}
        title="模型"
        aria-label="模型"
        placeholder="默认模型"
        onChange={(nextModel) => onChange({ model: nextModel, thinking })}
      />

      {runtime === 'pi' && syncButton}

      <SelectMenu
        variant={variant}
        value={effectiveThinking}
        options={thinkingOptions}
        disabled={disabled}
        searchable={false}
        menuWidth={160}
        title="思考强度"
        aria-label="思考强度"
        onChange={(nextThinking) => onChange({ model, thinking: nextThinking as ThinkingLevel })}
      />

      {approvalOptions && (
        <SelectMenu
          variant={variant}
          value={effectiveApproval}
          options={approvalMenuOptions}
          disabled={approvalDisabled ?? disabled}
          searchable={false}
          menuWidth={170}
          title="执行权限模式"
          aria-label="执行权限模式"
          onChange={(nextMode) => onApprovalChange?.(nextMode as ApprovalMode)}
        />
      )}
    </div>
  );
}
