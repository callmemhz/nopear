// Pure multi-runtime model/thinking/approval transition logic shared by ModelPicker, NewSession, and SessionScreen.
import {
  clampThinkingForRuntime,
  RUNTIME_APPROVAL_OPTIONS,
} from '@nopear/core';
import type {
  AgentRuntime,
  ApprovalMode,
  ModelInfo,
  RuntimeInfo,
  ThinkingLevel,
} from '@nopear/protocol';

export const RUNTIME_LABELS: Record<AgentRuntime, string> = {
  pi: 'NoPear (API)',
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  grok: 'Grok',
};

export const RUNTIME_SHORT_LABELS: Record<AgentRuntime, string> = {
  pi: 'NoPear',
  claude: 'Claude',
  codex: 'Codex',
  agy: 'AGY',
  grok: 'Grok',
};

export interface ModelPickerValue {
  runtime: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode: ApprovalMode;
}

export function modelsForRuntime(
  runtime: AgentRuntime,
  fallbackModels: readonly ModelInfo[],
  runtimes?: readonly RuntimeInfo[],
): ModelInfo[] {
  if (runtimes && runtimes.length > 0) {
    const rt = runtimes.find((r) => r.id === runtime);
    if (rt) return rt.models;
    return runtime === 'pi' ? [...fallbackModels] : [];
  }
  return [...fallbackModels];
}

export function approvalLabel(runtime: AgentRuntime, mode: ApprovalMode | undefined): string | null {
  const options = RUNTIME_APPROVAL_OPTIONS[runtime];
  if (!options || options.length === 0) return null;
  const active = mode ?? 'yolo';
  return options.find((o) => o.id === active)?.label ?? options[0]!.label;
}

export function pickNextRuntimeState(opts: {
  nextRuntime: AgentRuntime;
  currentModel: string;
  currentThinking: ThinkingLevel;
  currentApproval?: ApprovalMode;
  fallbackModels: readonly ModelInfo[];
  runtimes?: readonly RuntimeInfo[];
  defaultModel?: string;
}): ModelPickerValue {
  const {
    nextRuntime,
    currentModel,
    currentThinking,
    currentApproval,
    fallbackModels,
    runtimes,
    defaultModel,
  } = opts;
  const rtInfo = runtimes?.find((r) => r.id === nextRuntime);
  const candidates = modelsForRuntime(nextRuntime, fallbackModels, runtimes);
  const keepCurrent = Boolean(currentModel) && candidates.some((m) => m.id === currentModel);
  const model = keepCurrent
    ? currentModel
    : (rtInfo?.defaultModel || (nextRuntime === 'pi' ? defaultModel : '') || candidates[0]?.id || '');
  const thinking = clampThinkingForRuntime(nextRuntime, currentThinking);
  const approvalOptions = RUNTIME_APPROVAL_OPTIONS[nextRuntime];
  const desiredApproval = currentApproval ?? 'yolo';
  const approvalMode: ApprovalMode =
    approvalOptions && !approvalOptions.some((o) => o.id === desiredApproval)
      ? approvalOptions[0]!.id
      : desiredApproval;
  return { runtime: nextRuntime, model, thinking, approvalMode };
}
