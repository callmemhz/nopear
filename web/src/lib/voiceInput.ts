import type { AsrModelStatus, AsrTranscribeResult } from '@nopear/protocol';
import { encodeMonoPcm16Wav, SENSEVOICE_SMALL_SAMPLE_RATE } from '@nopear/core';
import { engine } from '../engine';
import { getDesktopBridge } from './desktop';

export interface ActiveVoiceRecording {
  /** Stop recording and return a 16 kHz 16-bit mono WAV Base64 payload + duration in ms. */
  stop(): Promise<{ wavBase64: string; durationMs: number }>;
  /** Abort recording and release microphone hardware immediately. */
  cancel(): void;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function resampleLinear(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || input.length === 0) return input;
  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

async function resampleTo16kMono(samples: Float32Array, srcRate: number): Promise<Float32Array> {
  if (samples.length === 0 || srcRate === SENSEVOICE_SMALL_SAMPLE_RATE) {
    return samples;
  }
  if (typeof OfflineAudioContext !== 'undefined') {
    try {
      const targetFrames = Math.max(
        1,
        Math.ceil((samples.length / srcRate) * SENSEVOICE_SMALL_SAMPLE_RATE),
      );
      const offline = new OfflineAudioContext(1, targetFrames, SENSEVOICE_SMALL_SAMPLE_RATE);
      const buffer = offline.createBuffer(1, samples.length, srcRate);
      buffer.getChannelData(0).set(samples);
      const source = offline.createBufferSource();
      source.buffer = buffer;
      source.connect(offline.destination);
      source.start(0);
      const rendered = await offline.startRendering();
      return new Float32Array(rendered.getChannelData(0));
    } catch {
      // Fall back to deterministic linear interpolation below
    }
  }
  return resampleLinear(samples, srcRate, SENSEVOICE_SMALL_SAMPLE_RATE);
}

/**
 * Starts capturing live microphone audio and streaming RMS levels (`0..1`),
 * releasing the OS microphone indicator cleanly on `stop()` or `cancel()`.
 */
export async function startVoiceRecording(opts?: {
  onLevel?: (level: number) => void;
}): Promise<ActiveVoiceRecording> {
  const desktopAsr = getDesktopBridge()?.asr;
  if (desktopAsr) {
    const granted = await desktopAsr.requestMicrophoneAccess();
    if (!granted) {
      throw new Error('未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 NoPear');
    }
  }

  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风录音（需 HTTPS 或桌面客户端）');
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const muteGain = ctx.createGain();
  muteGain.gain.value = 0;

  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  let closed = false;
  const startedAt = Date.now();

  processor.onaudioprocess = (ev) => {
    if (closed) return;
    const input = ev.inputBuffer.getChannelData(0);
    const copy = new Float32Array(input.length);
    copy.set(input);
    chunks.push(copy);
    totalSamples += copy.length;

    if (opts?.onLevel) {
      let sumSq = 0;
      for (let i = 0; i < copy.length; i += 4) {
        const v = copy[i] ?? 0;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, Math.ceil(copy.length / 4)));
      opts.onLevel(Math.min(1, rms * 4.5));
    }
  };

  source.connect(processor);
  processor.connect(muteGain);
  muteGain.connect(ctx.destination);

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try {
      processor.disconnect();
      source.disconnect();
      muteGain.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
    try {
      await ctx.close();
    } catch {
      // Ignore
    }
  };

  return {
    async stop() {
      const sampleRate = ctx.sampleRate || 48000;
      const elapsedMs = Date.now() - startedAt;
      await cleanup();

      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      const mono16k = await resampleTo16kMono(merged, sampleRate);
      const wavBytes = encodeMonoPcm16Wav(mono16k, SENSEVOICE_SMALL_SAMPLE_RATE);
      const durationMs =
        mono16k.length > 0
          ? Math.round((mono16k.length / SENSEVOICE_SMALL_SAMPLE_RATE) * 1000)
          : elapsedMs;
      return {
        wavBase64: uint8ToBase64(wavBytes),
        durationMs,
      };
    },
    cancel() {
      void cleanup();
    },
  };
}

export async function getAsrStatus(workerId?: string): Promise<AsrModelStatus> {
  const desktopAsr = getDesktopBridge()?.asr;
  if (desktopAsr) {
    return desktopAsr.getStatus();
  }
  if (!workerId) {
    throw new Error('请选择一台在线机器以管理本地语音模型');
  }
  return engine.rpc(workerId, 'asr.status', {});
}

export async function prepareAsrModel(workerId?: string): Promise<AsrModelStatus> {
  const desktopAsr = getDesktopBridge()?.asr;
  if (desktopAsr) {
    return desktopAsr.prepare();
  }
  if (!workerId) {
    throw new Error('请选择一台在线机器以下载语音模型');
  }
  return engine.rpc(workerId, 'asr.prepare', {});
}

export async function clearAsrModel(workerId?: string): Promise<AsrModelStatus> {
  const desktopAsr = getDesktopBridge()?.asr;
  if (desktopAsr) {
    return desktopAsr.clear();
  }
  if (!workerId) {
    throw new Error('请选择一台在线机器以清理语音模型');
  }
  return engine.rpc(workerId, 'asr.clear', {});
}

export async function transcribeVoiceWav(
  wavBase64: string,
  workerId?: string,
): Promise<AsrTranscribeResult> {
  const desktopAsr = getDesktopBridge()?.asr;
  if (desktopAsr) {
    return desktopAsr.transcribe(wavBase64);
  }
  if (!workerId) {
    throw new Error('当前没有在线机器可执行本地 SenseVoice 语音识别');
  }
  return engine.rpc(workerId, 'asr.transcribe', { wavBase64 });
}
