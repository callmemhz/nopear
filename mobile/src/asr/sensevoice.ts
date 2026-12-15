// On-device SenseVoice Small (int8 ONNX) manager for iOS & Android via `expo-sherpa-onnx`.
import { useEffect, useState } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import { createSTT, type OfflineSTTEngine } from 'expo-sherpa-onnx';
import type { AsrModelStatus, AsrTranscribeResult } from '@nopear/protocol';
import {
  cleanSenseVoiceText,
  decodeWavToMonoFloat32,
  SENSEVOICE_SMALL_FILES,
  SENSEVOICE_SMALL_MODEL_ID,
  SENSEVOICE_SMALL_SAMPLE_RATE,
  SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
  type SenseVoiceFileSpec,
} from '@nopear/core';

/** Converts an Expo `file:///...` URI into a raw POSIX path expected by sherpa-onnx C/C++ `fopen`. */
export function toPosixPath(uri: string): string {
  if (uri.startsWith('file://')) {
    return decodeURIComponent(uri.slice('file://'.length));
  }
  return uri;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.replace(/^data:audio\/[^;]+;base64,/i, '');
  const bin = globalThis.atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

class MobileSenseVoiceManager {
  private downloading = false;
  private progressPct = 0;
  private downloadedBytes = 0;
  private totalBytes = SENSEVOICE_SMALL_TOTAL_APPROX_BYTES;
  private readyCache = false;
  private sizeBytesCache = 0;
  private lastError: string | undefined;
  private inFlightPrepare: Promise<AsrModelStatus> | null = null;
  private sttPromise: Promise<OfflineSTTEngine> | null = null;
  private sttInstance: OfflineSTTEngine | null = null;
  private readonly listeners = new Set<(status: AsrModelStatus) => void>();

  get modelDirUri(): string {
    const base = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? '';
    return `${base}models/${SENSEVOICE_SMALL_MODEL_ID}`;
  }

  subscribe(cb: (status: AsrModelStatus) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private snapshot(): AsrModelStatus {
    return {
      modelId: SENSEVOICE_SMALL_MODEL_ID,
      ready: this.readyCache,
      downloading: this.downloading,
      progressPct: this.readyCache ? 100 : this.progressPct,
      downloadedBytes: this.downloading
        ? this.downloadedBytes
        : this.readyCache
          ? this.sizeBytesCache
          : undefined,
      totalBytes: this.downloading
        ? this.totalBytes
        : this.readyCache
          ? this.sizeBytesCache
          : SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
      sizeBytes: this.sizeBytesCache > 0 ? this.sizeBytesCache : undefined,
      modelDir: toPosixPath(this.modelDirUri),
      error: this.lastError,
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const cb of this.listeners) {
      try {
        cb(snap);
      } catch {
        // Ignore listener errors
      }
    }
  }

  async refreshStatus(): Promise<AsrModelStatus> {
    let total = 0;
    let allReady = true;
    for (const spec of SENSEVOICE_SMALL_FILES) {
      const uri = `${this.modelDirUri}/${spec.filename}`;
      try {
        const info = await FileSystem.getInfoAsync(uri);
        if (!info.exists || info.isDirectory || (info.size ?? 0) < spec.expectedMinBytes) {
          allReady = false;
        } else {
          total += info.size ?? 0;
        }
      } catch {
        allReady = false;
      }
    }
    this.readyCache = allReady;
    this.sizeBytesCache = total;
    if (allReady) {
      this.progressPct = 100;
    }
    this.emit();
    return this.snapshot();
  }

  async prepare(): Promise<AsrModelStatus> {
    const cur = await this.refreshStatus();
    if (cur.ready) {
      this.lastError = undefined;
      return cur;
    }
    if (this.inFlightPrepare) {
      return this.inFlightPrepare;
    }
    this.inFlightPrepare = this.downloadMissingFiles().finally(() => {
      this.inFlightPrepare = null;
    });
    return this.inFlightPrepare;
  }

  private async downloadMissingFiles(): Promise<AsrModelStatus> {
    await FileSystem.makeDirectoryAsync(this.modelDirUri, { intermediates: true });
    this.downloading = true;
    this.lastError = undefined;
    this.downloadedBytes = 0;
    this.totalBytes = SENSEVOICE_SMALL_TOTAL_APPROX_BYTES;
    this.progressPct = 0;
    this.emit();

    try {
      let completedBytes = 0;
      const missing: SenseVoiceFileSpec[] = [];
      for (const spec of SENSEVOICE_SMALL_FILES) {
        const uri = `${this.modelDirUri}/${spec.filename}`;
        const info = await FileSystem.getInfoAsync(uri);
        if (info.exists && !info.isDirectory && (info.size ?? 0) >= spec.expectedMinBytes) {
          completedBytes += info.size ?? 0;
        } else {
          missing.push(spec);
        }
      }

      this.downloadedBytes = completedBytes;
      this.progressPct = Math.min(99, Math.round((completedBytes / this.totalBytes) * 100));
      this.emit();

      for (const spec of missing) {
        const bytes = await this.downloadSingleSpec(spec, (written, expected) => {
          if (expected > 0) {
            const otherApprox = SENSEVOICE_SMALL_FILES
              .filter((s) => s.filename !== spec.filename)
              .reduce((sum, s) => sum + s.approxBytes, 0);
            this.totalBytes = Math.max(completedBytes + written, otherApprox + expected);
          }
          this.downloadedBytes = completedBytes + written;
          this.progressPct = Math.min(
            99,
            Math.max(0, Math.round((this.downloadedBytes / Math.max(1, this.totalBytes)) * 100)),
          );
          this.emit();
        });
        completedBytes += bytes;
      }

      this.downloading = false;
      this.sttPromise = null;
      return await this.refreshStatus();
    } catch (err) {
      this.downloading = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
      throw err;
    }
  }

  private async downloadSingleSpec(
    spec: SenseVoiceFileSpec,
    onProgress: (written: number, expected: number) => void,
  ): Promise<number> {
    const finalUri = `${this.modelDirUri}/${spec.filename}`;
    const partUri = `${finalUri}.part`;
    let lastErr: Error | null = null;

    for (const url of spec.urls) {
      try {
        await FileSystem.deleteAsync(partUri, { idempotent: true });
        let lastEmit = 0;
        const dl = FileSystem.createDownloadResumable(url, partUri, {}, (prog) => {
          const now = Date.now();
          if (now - lastEmit >= 120) {
            lastEmit = now;
            onProgress(
              prog.totalBytesWritten,
              prog.totalBytesExpectedToWrite > 0 ? prog.totalBytesExpectedToWrite : spec.approxBytes,
            );
          }
        });
        const res = await dl.downloadAsync();
        if (!res || (res.status !== 200 && res.status !== 206)) {
          throw new Error(`HTTP ${res?.status ?? 'error'}`);
        }
        const info = await FileSystem.getInfoAsync(partUri);
        const size = info.exists && !info.isDirectory ? (info.size ?? 0) : 0;
        if (size < spec.expectedMinBytes) {
          throw new Error(`下载文件大小不完整 (${size} bytes)`);
        }
        await FileSystem.deleteAsync(finalUri, { idempotent: true });
        await FileSystem.moveAsync({ from: partUri, to: finalUri });
        onProgress(size, size);
        return size;
      } catch (err) {
        await FileSystem.deleteAsync(partUri, { idempotent: true }).catch(() => {});
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw new Error(`下载 SenseVoice 模型 ${spec.filename} 失败：${lastErr?.message ?? '网络异常'}`);
  }

  async clear(): Promise<AsrModelStatus> {
    if (this.downloading) {
      throw new Error('模型正在下载中，请稍后再试');
    }
    if (this.sttInstance) {
      const old = this.sttInstance;
      this.sttInstance = null;
      this.sttPromise = null;
      await old.destroy().catch(() => {});
    } else {
      this.sttPromise = null;
    }
    await FileSystem.deleteAsync(this.modelDirUri, { idempotent: true });
    this.readyCache = false;
    this.sizeBytesCache = 0;
    this.progressPct = 0;
    this.downloadedBytes = 0;
    this.lastError = undefined;
    this.emit();
    return this.snapshot();
  }

  private async ensureEngine(): Promise<OfflineSTTEngine> {
    await this.prepare();
    if (this.sttPromise) {
      return this.sttPromise;
    }
    const modelPath = toPosixPath(`${this.modelDirUri}/model.int8.onnx`);
    const tokensPath = toPosixPath(`${this.modelDirUri}/tokens.txt`);
    this.sttPromise = createSTT({
      featConfig: {
        sampleRate: SENSEVOICE_SMALL_SAMPLE_RATE,
        featureDim: 80,
      },
      modelConfig: {
        senseVoice: {
          model: modelPath,
          language: 'auto',
          useInverseTextNormalization: true,
        },
        tokens: tokensPath,
        numThreads: 2,
        provider: 'cpu',
        debug: false,
      },
    })
      .then((inst) => {
        this.sttInstance = inst;
        return inst;
      })
      .catch((err) => {
        this.sttPromise = null;
        this.sttInstance = null;
        throw err;
      });
    return this.sttPromise;
  }

  async transcribeFileUri(fileUri: string): Promise<AsrTranscribeResult> {
    const t0 = Date.now();
    const stt = await this.ensureEngine();
    const posixPath = toPosixPath(fileUri);

    try {
      const raw = await stt.transcribeFile(posixPath);
      const elapsedMs = Date.now() - t0;
      return {
        text: cleanSenseVoiceText(raw.text ?? ''),
        rawText: raw.text,
        lang: cleanSenseVoiceText(raw.lang ?? '') || undefined,
        durationMs: 0,
        elapsedMs,
      };
    } catch {
      // Fallback: parse RIFF WAV chunks in JS (handles arbitrary iOS AVAudioRecorder FLLR padding)
      const b64 = await FileSystem.readAsStringAsync(fileUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const decoded = decodeWavToMonoFloat32(base64ToUint8Array(b64));
      if (decoded.samples.length < 800) {
        return { text: '', durationMs: decoded.durationMs, elapsedMs: Date.now() - t0 };
      }
      const raw = await stt.transcribeSamples(Array.from(decoded.samples), decoded.sampleRate);
      return {
        text: cleanSenseVoiceText(raw.text ?? ''),
        rawText: raw.text,
        lang: cleanSenseVoiceText(raw.lang ?? '') || undefined,
        durationMs: decoded.durationMs,
        elapsedMs: Date.now() - t0,
      };
    }
  }
}

export const mobileSenseVoice = new MobileSenseVoiceManager();

export function useMobileAsrStatus(): AsrModelStatus {
  const [status, setStatus] = useState<AsrModelStatus>(() => ({
    modelId: SENSEVOICE_SMALL_MODEL_ID,
    ready: false,
    downloading: false,
    progressPct: 0,
    totalBytes: SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
  }));

  useEffect(() => {
    void mobileSenseVoice.refreshStatus().then(setStatus).catch(() => {});
    return mobileSenseVoice.subscribe(setStatus);
  }, []);

  return status;
}
