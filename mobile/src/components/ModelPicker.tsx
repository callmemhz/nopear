// Pick model (from worker.info.models, with search & provider grouping) and thinking level.
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { filterAndGroupModels, THINKING_LABEL } from '@nopear/core';
import { THINKING_LEVELS, type ModelInfo, type ThinkingLevel } from '@nopear/protocol';
import { Field, Row, Section, Sheet, usePalette } from '../theme';

export function ModelPicker(props: {
  visible: boolean;
  models: ModelInfo[];
  model: string;
  thinking: ThinkingLevel;
  onClose: () => void;
  onChange: (v: { model: string; thinking: ThinkingLevel }) => void;
}) {
  const c = usePalette();
  const [query, setQuery] = useState('');
  const check = <Text style={{ color: c.tint, fontSize: 17 }}>✓</Text>;

  const groups = useMemo(
    () => filterAndGroupModels(props.models, query, { currentModel: props.model }),
    [props.models, query, props.model],
  );

  return (
    <Sheet visible={props.visible} title="模型与思考" onClose={() => { setQuery(''); props.onClose(); }}>
      {props.models.length > 5 ? (
        <View style={{ marginBottom: 12 }}>
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder="搜索模型名称或 ID…"
            clearButtonMode="while-editing"
          />
        </View>
      ) : null}

      {props.models.length === 0 && !props.model ? (
        <Section title="模型">
          <Row title="（该机器未报告可用模型）" last />
        </Section>
      ) : groups.length === 0 ? (
        <Section title="模型">
          <Row title="没有匹配的模型" last />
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
                onPress={() => props.onChange({ model: m.id, thinking: props.thinking })}
              />
            ))}
          </Section>
        ))
      )}

      <Section title="思考强度" footer="修改在下一轮生效">
        {THINKING_LEVELS.map((t, i) => (
          <Row
            key={t}
            title={`思考 · ${THINKING_LABEL[t]}`}
            subtitle={t}
            last={i === THINKING_LEVELS.length - 1}
            right={t === props.thinking ? check : undefined}
            onPress={() => props.onChange({ model: props.model, thinking: t })}
          />
        ))}
      </Section>
      <View style={{ height: 20 }} />
    </Sheet>
  );
}
