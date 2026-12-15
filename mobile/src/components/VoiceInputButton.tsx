import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  AudioModule,
  AudioQuality,
  IOSOutputFormat,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  type AudioRecorder,
  type RecordingOptions,
} from 'expo-audio';
import * as FileSystem from 'expo-file-system/legacy';
import { formatRecordingDuration, SENSEVOICE_SMALL_SAMPLE_RATE } from '@nopear/core';
import { mobileSenseVoice, useMobileAsrStatus } from '../asr/sensevoice';
import { usePalette } from '../theme';
import { Icon } from './Icon';

const SENSEVOICE_WAV_OPTIONS: RecordingOptions = {
  extension: '.wav',
  sampleRate: SENSEVOICE_SMALL_SAMPLE_RATE,
  numberOfChannels: 1,
  bitRate: 256000,
  android: {
    extension: '.wav',
    outputFormat: 'default',
    audioEncoder: 'default',
    sampleRate: SENSEVOICE_SMALL_SAMPLE_RATE,
  },
  ios: {
    extension: '.wav',
    sampleRate: SENSEVOICE_SMALL_SAMPLE_RATE,
    outputFormat: IOSOutputFormat.LINEARPCM,
    audioQuality: AudioQuality.MAX,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: 'audio/webm',
    bitsPerSecond: 128000,
  },
};

export type MobileVoicePhase = 'idle' | 'recording' | 'transcribing';

export interface MobileVoiceInputHandle {
  readonly phase: MobileVoicePhase;
  finishAndSend(steer?: boolean): Promise<void>;
  finishToDraft(): Promise<void>;
  cancel(): Promise<void>;
}

export interface MobileVoiceInputButtonProps {
  disabled?: boolean;
  onTranscript: (text: string) => void;
  onSendTranscript?: (text: string, steer?: boolean) => void | Promise<void>;
  onPhaseChange?: (phase: MobileVoicePhase) => void;
}

export const VoiceInputButton = forwardRef<MobileVoiceInputHandle, MobileVoiceInputButtonProps>(
  function VoiceInputButton(
    { disabled, onTranscript, onSendTranscript, onPhaseChange },
    ref,
  ) {
    const c = usePalette();
    const status = useMobileAsrStatus();
    const [phase, setPhaseState] = useState<MobileVoicePhase>('idle');
    const [sendingAfterTranscribe, setSendingAfterTranscribe] = useState(false);
    const [elapsedMs, setElapsedMs] = useState(0);
    const recorderRef = useRef<AudioRecorder | null>(null);
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const startedAtRef = useRef<number>(0);

    const setPhase = useCallback(
      (next: MobileVoicePhase) => {
        setPhaseState(next);
        onPhaseChange?.(next);
      },
      [onPhaseChange],
    );

    const clearTimer = useCallback(() => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    const cleanupRecorder = useCallback(
      async (deleteFile: boolean) => {
        clearTimer();
        const rec = recorderRef.current;
        recorderRef.current = null;
        let uri: string | null = null;
        if (rec) {
          try {
            if (rec.isRecording) {
              await rec.stop();
            }
            uri = rec.uri;
          } catch {
            // Ignore stop errors
          }
        }
        await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
        if (deleteFile && uri) {
          await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        }
        return uri;
      },
      [clearTimer],
    );

    useEffect(() => {
      return () => {
        void cleanupRecorder(true);
      };
    }, [cleanupRecorder]);

    const startRecording = async () => {
      if (disabled || phase !== 'idle') return;
      try {
        const perm = await requestRecordingPermissionsAsync();
        if (!perm.granted) {
          Alert.alert(
            '需要麦克风权限',
            '请在 iOS「设置 → NoPear → 麦克风」中允许访问麦克风以使用本地语音输入。',
          );
          return;
        }

        if (!status.ready && !status.downloading) {
          void mobileSenseVoice.prepare().catch(() => {});
        }

        await setAudioModeAsync({
          allowsRecording: true,
          playsInSilentMode: true,
        });

        const rec = new AudioModule.AudioRecorder(SENSEVOICE_WAV_OPTIONS);
        await rec.prepareToRecordAsync(SENSEVOICE_WAV_OPTIONS);
        rec.record();
        recorderRef.current = rec;
        startedAtRef.current = Date.now();
        setElapsedMs(0);
        setPhase('recording');
        timerRef.current = setInterval(() => {
          setElapsedMs(Date.now() - startedAtRef.current);
        }, 200);
      } catch (err) {
        await cleanupRecorder(true);
        setPhase('idle');
        Alert.alert('无法启动录音', err instanceof Error ? err.message : String(err));
      }
    };

    const cancelRecording = useCallback(async () => {
      await cleanupRecorder(true);
      setSendingAfterTranscribe(false);
      setElapsedMs(0);
      setPhase('idle');
    }, [cleanupRecorder, setPhase]);

    const finishInternal = useCallback(
      async (mode: 'draft' | 'send', steer = false) => {
        const durationMs = Date.now() - startedAtRef.current;
        setSendingAfterTranscribe(mode === 'send');
        setPhase('transcribing');
        const uri = await cleanupRecorder(false);
        if (!uri || durationMs < 250) {
          if (uri) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
          setSendingAfterTranscribe(false);
          setPhase('idle');
          if (mode === 'send' && onSendTranscript) {
            await onSendTranscript('', steer);
          }
          return;
        }
        try {
          const res = await mobileSenseVoice.transcribeFileUri(uri);
          setSendingAfterTranscribe(false);
          setPhase('idle');
          if (mode === 'send' && onSendTranscript) {
            await onSendTranscript(res.text ?? '', steer);
          } else if (res.text) {
            onTranscript(res.text);
          }
        } catch (err) {
          setSendingAfterTranscribe(false);
          setPhase('idle');
          Alert.alert('本地语音识别失败', err instanceof Error ? err.message : String(err));
        } finally {
          await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        }
      },
      [cleanupRecorder, onSendTranscript, onTranscript, setPhase],
    );

    useImperativeHandle(
      ref,
      () => ({
        phase,
        finishAndSend: (steer = false) => finishInternal('send', steer),
        finishToDraft: () => finishInternal('draft', false),
        cancel: cancelRecording,
      }),
      [cancelRecording, finishInternal, phase],
    );

    if (phase === 'recording') {
      return (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            height: 32,
            paddingHorizontal: 9,
            borderRadius: 16,
            backgroundColor: 'rgba(239, 68, 68, 0.12)',
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(239, 68, 68, 0.45)',
          }}
        >
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: '#ef4444',
            }}
          />
          <Text
            style={{
              color: '#ef4444',
              fontSize: 12,
              fontWeight: '600',
              fontVariant: ['tabular-nums'],
            }}
          >
            {formatRecordingDuration(elapsedMs)}
          </Text>
          <Pressable
            onPress={() => void cancelRecording()}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="取消录音"
            style={{
              width: 22,
              height: 22,
              borderRadius: 11,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="x" size={13} color={c.sub} />
          </Pressable>
          <Pressable
            onPress={() => void finishInternal('draft')}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="转文字"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 3,
              height: 22,
              paddingHorizontal: 8,
              borderRadius: 11,
              backgroundColor: c.elevated,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: c.lineStrong,
            }}
          >
            <Icon name="check" size={11} color={c.text} strokeWidth={2.2} />
            <Text style={{ color: c.text, fontSize: 11.5, fontWeight: '600' }}>转文字</Text>
          </Pressable>
        </View>
      );
    }

    if (phase === 'transcribing') {
      const dl = !status.ready && status.downloading;
      return (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            height: 32,
            paddingHorizontal: 10,
            borderRadius: 16,
            backgroundColor: c.elevated,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: c.lineStrong,
          }}
        >
          <ActivityIndicator size="small" color={c.tint} />
          <Text style={{ color: c.sub, fontSize: 12, fontWeight: '500' }}>
            {dl
              ? `下载模型 ${status.progressPct}%…`
              : !status.ready
                ? '准备模型…'
                : sendingAfterTranscribe
                  ? '识别发送中…'
                  : '识别中…'}
          </Text>
        </View>
      );
    }

    return (
      <Pressable
        onPress={() => void startRecording()}
        disabled={disabled}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel="本地语音输入"
        style={({ pressed }) => ({
          width: 32,
          height: 32,
          borderRadius: 16,
          alignItems: 'center',
          justifyContent: 'center',
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: c.lineStrong,
          backgroundColor: pressed ? c.hover : 'transparent',
          opacity: disabled ? 0.5 : 1,
        })}
      >
        <Icon name="mic" size={16.5} color={c.sub} />
      </Pressable>
    );
  },
);
