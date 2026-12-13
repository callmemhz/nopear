// Multi-runtime picker: Agent runtime (pi / claude / codex / agy / grok), searchable & channel-grouped
// model list, runtime-specific thinking effort, and CLI approval mode.
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import {
  clampThinkingForRuntime,
  filterAndGroupModels,
  RUNTIME_APPROVAL_OPTIONS,
  RUNTIME_THINKING_LEVELS,
  THINKING_LABEL,
} from '@nopear/core';
import {
  AGENT_RUNTIMES,
  THINKING_LEVELS,
  type AgentRuntime,
  type ApprovalMode,
  type ModelInfo,
  type RuntimeInfo,
  type ThinkingLevel,
} from '@nopear/protocol';
import {
  approvalLabel,
  modelsForRuntime,
  pickNextRuntimeState,
  RUNTIME_LABELS,
  RUNTIME_SHORT_LABELS,
  type ModelPickerValue,
} from '../runtimePicker';
import { Field, Pill, Row, Section, Sheet, usePalette } from '../theme';

export {
  approvalLabel,
  modelsForRuntime,
  pickNextRuntimeState,
  RUNTIME_LABELS,
  RUNTIME_SHORT_LABELS,
  type ModelPickerValue,
};

export function ModelPicker(props: {
  visible: boolean;
  models: ModelInfo[];
  runtimes?: RuntimeInfo[];
  runtime?: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode?: ApprovalMode;
  defaultModel?: string;
  onClose: () => void;
  onChange: (v: ModelPickerValue) => void;
}) {
  const c = usePalette();
  const [query, setQuery] = useState('');
  const check = <Text style={{ color: c.tint, fontSize: 17, fontWeight: '600' }}>✓</Text>;

  const activeRuntime: AgentRuntime = props.runtime ?? 'pi';
  const activeApproval: ApprovalMode = props.approvalMode ?? 'yolo';

  const runtimeItems = useMemo<RuntimeInfo[]>(() => {
    if (!props.runtimes || props.runtimes.length === 0) return [];
    const byId = new Map(props.runtimes.map((r) => [r.id, r]));
    const ordered: RuntimeInfo[] = [];
    for (const id of AGENT_RUNTIMES) {
      const found = byId.get(id);
      if (found) ordered.push(found);
    }
    for (const r of props.runtimes) {
      if (!ordered.some((x) => x.id === r.id)) ordered.push(r);
    }
    return ordered;
  }, [props.runtimes]);

  const activeModels = useMemo(
    () => modelsForRuntime(activeRuntime, props.models, props.runtimes),
    [activeRuntime, props.models, props.runtimes],
  );

  const groups = useMemo(
    () => filterAndGroupModels(activeModels, query, { currentModel: props.model }),
    [activeModels, query, props.model],
  );

  const thinkingLevels = RUNTIME_THINKING_LEVELS[activeRuntime] ?? THINKING_LEVELS;
  const approvalOptions = RUNTIME_APPROVAL_OPTIONS[activeRuntime];

  const selectRuntime = (rt: RuntimeInfo) => {
    if (!rt.available) return;
    setQuery('');
    props.onChange(
      pickNextRuntimeState({
        nextRuntime: rt.id,
        currentModel: props.model,
        currentThinking: props.thinking,
        currentApproval: activeApproval,
        fallbackModels: props.models,
        runtimes: props.runtimes,
        defaultModel: props.defaultModel,
      }),
    );
  };

  return (
    <Sheet
      visible={props.visible}
      title="引擎、模型与思考"
      onClose={() => {
        setQuery('');
        props.onClose();
      }}
    >
      {runtimeItems.length > 0 ? (
        <Section title="Agent 引擎">
          {runtimeItems.map((rt, idx) => {
            const selected = rt.id === activeRuntime;
            const displayName = RUNTIME_LABELS[rt.id] || rt.name || rt.id;
            return (
              <Row
                key={rt.id}
                title={displayName}
                subtitle={
                  rt.available
                    ? (rt.models.length > 0 ? `${rt.models.length} 个可用模型` : '使用引擎默认模型')
                    : '该机器未安装或未配置此引擎'
                }
                last={idx === runtimeItems.length - 1}
                onPress={rt.available ? () => selectRuntime(rt) : undefined}
                right={
                  !rt.available ? (
                    <Pill text="不可用" color={c.faint} bg={c.elevated} />
                  ) : selected ? (
                    check
                  ) : undefined
                }
              />
            );
          })}
        </Section>
      ) : null}

      {activeModels.length > 4 || query.trim().length > 0 ? (
        <View style={{ marginHorizontal: 16, marginTop: 18 }}>
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder="搜索模型名称、ID 或渠道（如 X-Max / Claude）…"
            clearButtonMode="while-editing"
          />
        </View>
      ) : null}

      {activeModels.length === 0 && !props.model ? (
        <Section title="模型">
          <Row title="默认模型（由引擎自动选择）" last right={check} />
        </Section>
      ) : groups.length === 0 ? (
        <Section title="模型">
          <Row title="没有匹配的模型" subtitle={query ? `未找到「${query}」` : undefined} last />
        </Section>
      ) : (
        groups.map((g, gi) => (
          <Section key={g.group ?? `models-${gi}`} title={g.group ? `模型 · ${g.group}` : '模型'}>
            {g.items.map((m, i) => (
              <Row
                key={m.id}
                title={m.name || m.id}
                subtitle={m.name && m.name !== m.id ? m.id : undefined}
                last={i === g.items.length - 1}
                right={m.id === props.model ? check : undefined}
                onPress={() =>
                  props.onChange({
                    runtime: activeRuntime,
                    model: m.id,
                    thinking: clampThinkingForRuntime(activeRuntime, props.thinking),
                    approvalMode: activeApproval,
                  })
                }
              />
            ))}
          </Section>
        ))
      )}

      <Section title="思考强度" footer="修改在下一轮生效">
        {thinkingLevels.map((t, i) => (
          <Row
            key={t}
            title={`思考 · ${THINKING_LABEL[t]}`}
            subtitle={t}
            last={i === thinkingLevels.length - 1}
            right={t === props.thinking ? check : undefined}
            onPress={() =>
              props.onChange({
                runtime: activeRuntime,
                model: props.model,
                thinking: t,
                approvalMode: activeApproval,
              })
            }
          />
        ))}
      </Section>

      {approvalOptions && approvalOptions.length > 0 ? (
        <Section title="权限模式" footer="控制 CLI 引擎执行文件写入与终端命令时的审批策略">
          {approvalOptions.map((opt, i) => (
            <Row
              key={opt.id}
              title={opt.label}
              subtitle={opt.id}
              last={i === approvalOptions.length - 1}
              right={opt.id === activeApproval ? check : undefined}
              onPress={() =>
                props.onChange({
                  runtime: activeRuntime,
                  model: props.model,
                  thinking: clampThinkingForRuntime(activeRuntime, props.thinking),
                  approvalMode: opt.id,
                })
              }
            />
          ))}
        </Section>
      ) : null}

      <View style={{ height: 20 }} />
    </Sheet>
  );
}
