/// <reference path="./sherpa-onnx-node.d.ts" />
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, homedir } from 'node:os';
import { join } from 'node:path';
import type { AsrModelStatus, AsrTranscribeResult } from '@nopear/protocol';
import {
  cleanSenseVoiceText,
  decodeWavToMonoFloat32,
  SENSEVOICE_SMALL_FILES,
  SENSEVOICE_SMALL_MODEL_ID,
  SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
  type SenseVoiceFileSpec,
} from '@nopear/core/asr';
import type { OfflineRecognizer } from 'sherpa-onnx-node';

export interface SenseVoiceServiceOptions {
  modelDir?: string;
  numThreads?: number;
}

type SherpaModule = typeof import('sherpa-onnx-node');

function loadSherpaModule(): SherpaModule {
  // Resolve safely in both ESM tsx worker and CJS esbuild Electron main bundle
  const req =
    typeof require === 'function'
      ? require
      : createRequire(
          typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json'),
        );
  return req('sherpa-onnx-node') as SherpaModule;
}

export class SenseVoiceService {
  readonly modelDir: string;
  private readonly numThreads: number;
  private downloading = false;
  private progressPct = 0;
  private downloadedBytes = 0;
  private totalBytes = SENSEVOICE_SMALL_TOTAL_APPROX_BYTES;
  private lastError: string | undefined;
  private inFlightPrepare: Promise<AsrModelStatus> | null = null;
  private recognizerPromise: Promise<OfflineRecognizer> | null = null;
  private recognizerLang = 'auto';
  private readonly listeners = new Set<(status: AsrModelStatus) => void>();

  constructor(opts: SenseVoiceServiceOptions = {}) {
    this.modelDir = opts.modelDir ?? join(homedir(), '.nopear', 'models', SENSEVOICE_SMALL_MODEL_ID);
    const coreCount = Math.max(1, cpus()?.length ?? 4);
    this.numThreads = opts.numThreads ?? Math.min(4, Math.max(2, Math.floor(coreCount / 2)));
  }

  onStatusChange(cb: (status: AsrModelStatus) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emitStatus(): void {
    const snap = this.getStatus();
    for (const cb of this.listeners) {
      try {
        cb(snap);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private checkFilesOnDisk(): { ready: boolean; sizeBytes: number } {
    let total = 0;
    let allReady = true;
    for (const spec of SENSEVOICE_SMALL_FILES) {
      const p = join(this.modelDir, spec.filename);
      if (!existsSync(p)) {
        allReady = false;
        continue;
      }
      try {
        const st = statSync(p);
        if (!st.isFile() || st.size < spec.expectedMinBytes) {
          allReady = false;
        } else {
          total += st.size;
        }
      } catch {
        allReady = false;
      }
    }
    return { ready: allReady, sizeBytes: total };
  }

  getStatus(): AsrModelStatus {
    const disk = this.checkFilesOnDisk();
    return {
      modelId: SENSEVOICE_SMALL_MODEL_ID,
      ready: disk.ready,
      downloading: this.downloading,
      progressPct: disk.ready ? 100 : this.progressPct,
      downloadedBytes: this.downloading ? this.downloadedBytes : disk.ready ? disk.sizeBytes : undefined,
      totalBytes: this.downloading ? this.totalBytes : disk.ready ? disk.sizeBytes : SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
      sizeBytes: disk.sizeBytes > 0 ? disk.sizeBytes : undefined,
      modelDir: this.modelDir,
      error: this.lastError,
    };
  }

  async prepare(): Promise<AsrModelStatus> {
    const current = this.checkFilesOnDisk();
    if (current.ready) {
      this.lastError = undefined;
      return this.getStatus();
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
    mkdirSync(this.modelDir, { recursive: true });
    this.downloading = true;
    this.lastError = undefined;
    this.downloadedBytes = 0;
    this.totalBytes = SENSEVOICE_SMALL_TOTAL_APPROX_BYTES;
    this.progressPct = 0;
    this.emitStatus();

    try {
      let completedBytes = 0;
      const missingSpecs: SenseVoiceFileSpec[] = [];

      for (const spec of SENSEVOICE_SMALL_FILES) {
        const target = join(this.modelDir, spec.filename);
        if (existsSync(target)) {
          try {
            const st = statSync(target);
            if (st.isFile() && st.size >= spec.expectedMinBytes) {
              completedBytes += st.size;
              continue;
            }
          } catch {
            // Re-download below
          }
        }
        missingSpecs.push(spec);
      }

      this.downloadedBytes = completedBytes;
      this.progressPct = Math.min(99, Math.round((completedBytes / this.totalBytes) * 100));
      this.emitStatus();

      for (const spec of missingSpecs) {
        const bytes = await this.downloadSingleFileWithFallback(spec, (inFileBytes, fileTotalBytes) => {
          if (fileTotalBytes > 0) {
            const otherApprox = SENSEVOICE_SMALL_FILES
              .filter((s) => s.filename !== spec.filename)
              .reduce((sum, s) => sum + s.approxBytes, 0);
            this.totalBytes = Math.max(completedBytes + inFileBytes, otherApprox + fileTotalBytes);
          }
          this.downloadedBytes = completedBytes + inFileBytes;
          this.progressPct = Math.min(
            99,
            Math.max(0, Math.round((this.downloadedBytes / Math.max(1, this.totalBytes)) * 100)),
          );
          this.emitStatus();
        });
        completedBytes += bytes;
      }

      this.downloading = false;
      this.progressPct = 100;
      this.recognizerPromise = null;
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      this.downloading = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitStatus();
      throw err;
    }
  }

  private async downloadSingleFileWithFallback(
    spec: SenseVoiceFileSpec,
    onProgress: (downloaded: number, total: number) => void,
  ): Promise<number> {
    const finalPath = join(this.modelDir, spec.filename);
    const partPath = `${finalPath}.part`;
    let lastErr: Error | null = null;

    for (const url of spec.urls) {
      try {
        rmSync(partPath, { force: true });
        const res = await fetch(url, { redirect: 'follow' });
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status} (${url})`);
        }
        const contentLen = Number(res.headers.get('content-length') || 0) || spec.approxBytes;
        const out = createWriteStream(partPath);
        const reader = res.body.getReader();
        let written = 0;
        let lastEmit = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const ok = out.write(value);
              written += value.byteLength;
              if (!ok) {
                await new Promise<void>((resolve) => out.once('drain', resolve));
              }
              const now = Date.now();
              if (now - lastEmit >= 120) {
                lastEmit = now;
                onProgress(written, contentLen);
              }
            }
          }
          await new Promise<void>((resolve, reject) => {
            out.end((err?: Error | null) => (err ? reject(err) : resolve()));
          });
        } catch (streamErr) {
          out.destroy();
          throw streamErr;
        }

        if (written < spec.expectedMinBytes) {
          throw new Error(`下载文件大小异常 (${written} bytes < ${spec.expectedMinBytes})`);
        }
        renameSync(partPath, finalPath);
        onProgress(written, written);
        return written;
      } catch (err) {
        rmSync(partPath, { force: true });
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw new Error(`下载 SenseVoice 模型文件 ${spec.filename} 失败：${lastErr?.message ?? '网络错误'}`);
  }

  async clear(): Promise<AsrModelStatus> {
    if (this.downloading) {
      throw new Error('模型正在下载中，请稍后再试');
    }
    this.recognizerPromise = null;
    this.lastError = undefined;
    this.progressPct = 0;
    this.downloadedBytes = 0;
    for (const spec of SENSEVOICE_SMALL_FILES) {
      rmSync(join(this.modelDir, spec.filename), { force: true });
      rmSync(join(this.modelDir, `${spec.filename}.part`), { force: true });
    }
    this.emitStatus();
    return this.getStatus();
  }

  private async ensureRecognizer(language: string): Promise<OfflineRecognizer> {
    await this.prepare();
    const lang = language || 'auto';
    if (this.recognizerPromise && this.recognizerLang === lang) {
      return this.recognizerPromise;
    }
    this.recognizerLang = lang;
    const sherpa = loadSherpaModule();
    const modelPath = join(this.modelDir, 'model.int8.onnx');
    const tokensPath = join(this.modelDir, 'tokens.txt');

    this.recognizerPromise = sherpa.OfflineRecognizer.createAsync({
      featConfig: {
        sampleRate: 16000,
        featureDim: 80,
      },
      modelConfig: {
        senseVoice: {
          model: modelPath,
          language: lang,
          useInverseTextNormalization: 1,
        },
        tokens: tokensPath,
        numThreads: this.numThreads,
        debug: 0,
        provider: 'cpu',
      },
    }).catch((err) => {
      this.recognizerPromise = null;
      throw err;
    });

    return this.recognizerPromise;
  }

  async transcribe(wavBase64: string, language = 'auto'): Promise<AsrTranscribeResult> {
    if (!wavBase64 || typeof wavBase64 !== 'string') {
      throw new Error('缺少音频数据');
    }
    const cleanB64 = wavBase64.replace(/^data:audio\/[^;]+;base64,/i, '');
    const wavBuf = Buffer.from(cleanB64, 'base64');
    const decoded = decodeWavToMonoFloat32(
      new Uint8Array(wavBuf.buffer, wavBuf.byteOffset, wavBuf.byteLength),
    );
    if (decoded.samples.length < 800) {
      return {
        text: '',
        durationMs: decoded.durationMs,
        elapsedMs: 0,
      };
    }

    const t0 = Date.now();
    const recognizer = await this.ensureRecognizer(language);
    const stream = recognizer.createStream();
    stream.acceptWaveform({
      sampleRate: decoded.sampleRate,
      samples: decoded.samples,
    });
    const raw = await recognizer.decodeAsync(stream);
    const elapsedMs = Date.now() - t0;
    const text = cleanSenseVoiceText(raw.text ?? '');
    const langTag = cleanSenseVoiceText(raw.lang ?? '') || raw.lang?.replace(/[<|>]/g, '') || undefined;

    return {
      text,
      rawText: raw.text,
      lang: langTag,
      durationMs: decoded.durationMs,
      elapsedMs,
    };
  }
}

export const defaultSenseVoiceService = new SenseVoiceService();
