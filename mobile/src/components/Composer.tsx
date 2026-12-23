// Chat composer: rounded card at the bottom with an optional compact top strip (`🟢 执行机器 · 项目标签 · 工作目录`),
// an auto-growing input, and a horizontally scrollable bottom toolbar (`＋` attachments + `引擎 · 模型 · 思考 · 权限` + send/stop).
// While running, tapping send queues the message (followUp); long-pressing it sends as 插队 (steer).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { parseBtw, type Attachment } from '@nopear/protocol';
import { mergeTranscribedText } from '@nopear/core';
import { exceedsTotal, pickImageAttachments } from '../compress';
import { Dot, useChatColumnMax, usePalette } from '../theme';
import { Icon, type IconName } from './Icon';
import {
  VoiceInputButton,
  type MobileVoiceInputHandle,
  type MobileVoicePhase,
} from './VoiceInputButton';

export interface ComposerChip {
  label: string;
  onPress: () => void;
  icon?: IconName;
}

export interface ComposerHeaderItem {
  label: string;
  onPress?: () => void;
  icon?: IconName;
  dotColor?: string;
  muted?: boolean;
}

export function ComposerHeaderStrip({ items }: { items: ComposerHeaderItem[] }) {
  const c = usePalette();
  if (items.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 4 }}
    >
      {items.map((item, idx) => {
        const inner = (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, maxWidth: 185 }}>
            {item.dotColor ? <Dot color={item.dotColor} size={6.5} /> : null}
            {item.icon ? <Icon name={item.icon} size={13} color={c.faint} /> : null}
            <Text
              numberOfLines={1}
              style={{
                color: item.muted ? c.faint : c.sub,
                fontSize: 12.5,
                fontWeight: idx === 0 ? '500' : '400',
              }}
            >
              {item.label}
            </Text>
          </View>
        );
        return (
          <View key={`${idx}-${item.label}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            {idx > 0 ? <Text style={{ color: c.faint, fontSize: 11 }}>·</Text> : null}
            {item.onPress ? (
              <Pressable
                onPress={item.onPress}
                hitSlop={6}
                accessibilityRole="button"
                style={({ pressed }) => ({
                  paddingHorizontal: 5,
                  paddingVertical: 3,
                  borderRadius: 8,
                  backgroundColor: pressed ? c.hover : 'transparent',
                })}
              >
                {inner}
              </Pressable>
            ) : (
              <View style={{ paddingHorizontal: 4, paddingVertical: 3 }}>{inner}</View>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}

function Chip({ chip, disabled }: { chip: ComposerChip; disabled?: boolean }) {
  const c = usePalette();
  return (
    <Pressable
      onPress={chip.onPress}
      disabled={disabled}
      hitSlop={4}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        height: 30,
        maxWidth: 180,
        paddingHorizontal: 9,
        borderRadius: 15,
        backgroundColor: pressed ? c.hover : c.elevated,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      {chip.icon ? <Icon name={chip.icon} size={13.5} color={c.sub} /> : null}
      <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12.5, fontWeight: '500', flexShrink: 1 }}>
        {chip.label}
      </Text>
      <Icon name="chevronDown" size={12} color={c.faint} />
    </Pressable>
  );
}

export function Composer(props: {
  value: string;
  onChange: (t: string) => void;
  running: boolean;
  disabled?: boolean;
  onSend: (text: string, attachments: Attachment[], delivery: 'followUp' | 'steer') => Promise<void> | void;
  onInterrupt: () => void;
  placeholder?: string;
  /** Optional compact top strip (`🟢 执行机器 · 项目标签 · 工作目录`). */
  header?: ReactNode;
  /** `/btw question` goes here instead of onSend (attachments stay in the composer). */
  onBtw?: (question: string) => void;
  runtime?: ComposerChip | null;
  model?: ComposerChip | null;
  thinking?: ComposerChip | null;
  approval?: ComposerChip | null;
  chips?: ComposerChip[];
  /** e.g. creating the session: the send button shows a spinner. */
  busy?: boolean;
  /** When onSend throws: put the text and attachments back (new session) instead of relying on the engine's failed bubble. */
  restoreOnError?: boolean;
  errorTitle?: string;
}) {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [picking, setPicking] = useState(false);
  const [keyboardShown, setKeyboardShown] = useState(false);
  const [voicePhase, setVoicePhase] = useState<MobileVoicePhase>('idle');
  const voiceRef = useRef<MobileVoiceInputHandle>(null);
  const inputRef = useRef<TextInput>(null);
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const latestValueRef = useRef(props.value);
  latestValueRef.current = props.value;

  useEffect(() => {
    const show = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setKeyboardShown(true),
    );
    const hide = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardShown(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const isVoiceRecording = voicePhase === 'recording';
  const isVoiceTranscribing = voicePhase === 'transcribing';
  const canSend =
    !props.disabled &&
    !props.busy &&
    !isVoiceTranscribing &&
    (isVoiceRecording || props.value.trim().length > 0 || attachments.length > 0);
  const chipList: ComposerChip[] =
    props.chips ??
    [props.runtime, props.model, props.thinking, props.approval].filter(
      (item): item is ComposerChip => Boolean(item),
    );

  const pick = async () => {
    setPicking(true);
    try {
      const more = await pickImageAttachments();
      const next = [...attachments, ...more];
      if (exceedsTotal(next)) Alert.alert('附件过大', '附件总量超过 45MB，请减少图片。');
      else setAttachments(next);
    } catch (e) {
      Alert.alert('无法读取图片', e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  };

  const sendWithText = async (rawText: string, steer = false) => {
    if (props.disabled || props.busy) return;
    const text = rawText.trim();
    if (!text && attachments.length === 0) return;
    const btw = props.onBtw ? parseBtw(text) : null;
    if (btw !== null) {
      if (btw) {
        props.onChange('');
        props.onBtw!(btw);
      }
      return;
    }
    const atts = attachments;
    props.onChange('');
    setAttachments([]);
    try {
      await props.onSend(text, atts, props.running && steer ? 'steer' : 'followUp');
    } catch (e) {
      if (props.restoreOnError) {
        props.onChange(text);
        setAttachments(atts);
      }
      Alert.alert(props.errorTitle ?? '发送失败', e instanceof Error ? e.message : String(e));
    }
  };

  const send = async (steer = false) => {
    if (!canSend) return;
    if (isVoiceRecording && voiceRef.current) {
      await voiceRef.current.finishAndSend(steer);
      return;
    }
    await sendWithText(props.value, steer);
  };

  const stop = props.running && !canSend && !isVoiceTranscribing;
  const columnMax = useChatColumnMax();
  return (
    <View
      style={{
        paddingHorizontal: 10,
        paddingTop: 4,
        paddingBottom: keyboardShown ? 8 : Math.max(insets.bottom, 10),
        backgroundColor: c.bg,
      }}
    >
      <View
        style={{
          width: '100%',
          maxWidth: columnMax,
          alignSelf: 'center',
          backgroundColor: c.card,
          borderRadius: 22,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: c.lineStrong,
          paddingTop: props.header ? 7 : 10,
          paddingHorizontal: 8,
          paddingBottom: 7,
          shadowColor: '#000',
          shadowOpacity: 0.06,
          shadowRadius: 10,
          shadowOffset: { width: 0, height: 2 },
          elevation: 2,
        }}
      >
        {props.header ? (
          <View
            style={{
              paddingBottom: 6,
              marginBottom: 6,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: c.sep,
            }}
          >
            {props.header}
          </View>
        ) : null}

        {attachments.length ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginBottom: 8, paddingHorizontal: 6 }}
            contentContainerStyle={{ gap: 8, paddingTop: 4 }}
          >
            {attachments.map((a, i) => (
              <Pressable
                key={i}
                onPress={() => setAttachments(attachments.filter((_, j) => j !== i))}
                accessibilityLabel={`移除 ${a.name}`}
              >
                {a.kind === 'image' ? (
                  <Image
                    source={{ uri: `data:${a.mediaType};base64,${a.dataBase64}` }}
                    style={{ width: 56, height: 56, borderRadius: 10 }}
                  />
                ) : (
                  <View
                    style={{
                      width: 56,
                      height: 56,
                      borderRadius: 10,
                      backgroundColor: c.elevated,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ color: c.sub, fontSize: 10 }} numberOfLines={2}>
                      {a.name}
                    </Text>
                  </View>
                )}
                <View
                  style={{
                    position: 'absolute',
                    top: -4,
                    right: -4,
                    width: 18,
                    height: 18,
                    borderRadius: 9,
                    backgroundColor: c.text,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Icon name="x" size={11} color={c.bg} strokeWidth={2.5} />
                </View>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}

        {props.running ? (
          <Text style={{ color: c.sub, fontSize: 12, paddingHorizontal: 8, paddingBottom: 6 }}>
            运行中 · 发送将排队（本轮结束后送达）· 长按发送可插队（当前工具调用后送达）
          </Text>
        ) : null}

        <TextInput
          ref={inputRef}
          value={props.value}
          onChangeText={props.onChange}
          onSelectionChange={(e) => {
            selectionRef.current = e.nativeEvent.selection;
          }}
          placeholder={props.placeholder ?? '给 AI 发消息'}
          placeholderTextColor={c.faint}
          multiline
          editable={!props.disabled}
          style={{
            maxHeight: 180,
            minHeight: 28,
            color: c.text,
            paddingHorizontal: 8,
            paddingTop: 2,
            paddingBottom: 7,
            fontSize: 16,
            lineHeight: 22,
          }}
        />

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Pressable
            onPress={pick}
            disabled={picking || props.disabled}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="添加图片"
            style={({ pressed }) => ({
              width: 32,
              height: 32,
              borderRadius: 16,
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: c.lineStrong,
              backgroundColor: pressed ? c.hover : 'transparent',
              opacity: props.disabled ? 0.5 : 1,
            })}
          >
            {picking ? (
              <ActivityIndicator size="small" color={c.sub} />
            ) : (
              <Icon name="plus" size={17} color={c.sub} />
            )}
          </Pressable>

          <VoiceInputButton
            ref={voiceRef}
            disabled={props.disabled || props.busy}
            onPhaseChange={setVoicePhase}
            onTranscript={(spoken) => {
              const cur = latestValueRef.current;
              const sel = selectionRef.current;
              const merged = mergeTranscribedText(cur, spoken, sel?.start, sel?.end);
              props.onChange(merged.text);
              selectionRef.current = { start: merged.cursor, end: merged.cursor };
              inputRef.current?.focus();
            }}
            onSendTranscript={(spoken, steer) => {
              const cur = latestValueRef.current;
              const sel = selectionRef.current;
              const merged = mergeTranscribedText(cur, spoken, sel?.start, sel?.end);
              selectionRef.current = null;
              return sendWithText(merged.text, Boolean(steer));
            }}
          />

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingRight: 4 }}
          >
            {chipList.map((chip, idx) => (
              <Chip key={`${idx}-${chip.label}`} chip={chip} disabled={props.disabled} />
            ))}
          </ScrollView>

          {stop ? (
            <Pressable
              onPress={props.onInterrupt}
              accessibilityRole="button"
              accessibilityLabel="停止"
              style={{
                width: 33,
                height: 33,
                borderRadius: 16.5,
                backgroundColor: c.text,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <View style={{ width: 11, height: 11, backgroundColor: c.bg, borderRadius: 2 }} />
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void send()}
              onLongPress={props.running ? () => void send(true) : undefined}
              delayLongPress={350}
              disabled={!canSend}
              accessibilityRole="button"
              accessibilityLabel={props.running ? '发送（排队）' : '发送'}
              accessibilityHint={props.running ? '长按插队发送' : undefined}
              style={{
                width: 33,
                height: 33,
                borderRadius: 16.5,
                backgroundColor: canSend || props.busy || isVoiceTranscribing ? c.tint : c.elevated,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {props.busy || isVoiceTranscribing ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <Icon name="arrowUp" size={17} color={canSend ? '#fff' : c.faint} strokeWidth={2.25} />
              )}
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
