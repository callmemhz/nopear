// Shared SenseVoice Small local ASR helpers across Web, macOS, Mobile (iOS/Android), and Worker.

export const SENSEVOICE_SMALL_MODEL_ID = 'sensevoice-small' as const;
export const SENSEVOICE_SMALL_SAMPLE_RATE = 16000;

export interface SenseVoiceFileSpec {
  filename: 'tokens.txt' | 'model.int8.onnx';
  expectedMinBytes: number;
  approxBytes: number;
  urls: readonly string[];
}

const HF_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';

export const SENSEVOICE_SMALL_FILES: readonly SenseVoiceFileSpec[] = [
  {
    filename: 'tokens.txt',
    expectedMinBytes: 100_000,
    approxBytes: 315_894,
    urls: [
      `https://huggingface.co/${HF_REPO}/resolve/main/tokens.txt`,
      `https://hf-mirror.com/${HF_REPO}/resolve/main/tokens.txt`,
    ],
  },
  {
    filename: 'model.int8.onnx',
    expectedMinBytes: 100_000_000,
    approxBytes: 239_233_841,
    urls: [
      `https://huggingface.co/${HF_REPO}/resolve/main/model.int8.onnx`,
      `https://hf-mirror.com/${HF_REPO}/resolve/main/model.int8.onnx`,
    ],
  },
] as const;

export const SENSEVOICE_SMALL_TOTAL_APPROX_BYTES = SENSEVOICE_SMALL_FILES.reduce(
  (sum, f) => sum + f.approxBytes,
  0,
);

const SENSEVOICE_TAG_RE = /<\|[^|<>]+\|>/g;

/**
 * Strips SenseVoice special control tokens (e.g. `<|zh|>`, `<|NEUTRAL|>`, `<|Speech|>`, `<|withitn|>`)
 * and normalizes whitespace.
 */
export function cleanSenseVoiceText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(SENSEVOICE_TAG_RE, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9]/.test(ch);
}

/**
 * Inserts or appends transcribed speech into an existing draft input string,
 * adding space boundaries between ASCII words while avoiding artificial spaces around CJK text.
 */
export function mergeTranscribedText(
  existing: string,
  transcribed: string,
  selectionStart?: number,
  selectionEnd?: number,
): { text: string; cursor: number } {
  const clean = cleanSenseVoiceText(transcribed);
  const start =
    selectionStart !== undefined && selectionStart >= 0
      ? Math.min(selectionStart, existing.length)
      : existing.length;
  const end =
    selectionEnd !== undefined && selectionEnd >= start
      ? Math.min(selectionEnd, existing.length)
      : start;

  if (!clean) {
    return { text: existing, cursor: end };
  }

  const before = existing.slice(0, start);
  const after = existing.slice(end);

  const prevChar = before.length > 0 ? before[before.length - 1] : undefined;
  const nextChar = after.length > 0 ? after[0] : undefined;
  const firstClean = clean[0];
  const lastClean = clean[clean.length - 1];

  const needLeadingSpace =
    prevChar !== undefined &&
    !/\s/.test(prevChar) &&
    isAsciiWordChar(prevChar) &&
    isAsciiWordChar(firstClean);

  const needTrailingSpace =
    nextChar !== undefined &&
    !/\s/.test(nextChar) &&
    isAsciiWordChar(lastClean) &&
    isAsciiWordChar(nextChar);

  const inserted = `${needLeadingSpace ? ' ' : ''}${clean}${needTrailingSpace ? ' ' : ''}`;
  const nextText = `${before}${inserted}${after}`;
  return {
    text: nextText,
    cursor: before.length + inserted.length,
  };
}

/**
 * Encodes Float32 mono audio samples ([-1, 1]) into a standard 44-byte RIFF 16-bit PCM WAV buffer.
 */
export function encodeMonoPcm16Wav(
  samples: Float32Array,
  sampleRate: number = SENSEVOICE_SMALL_SAMPLE_RATE,
): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // audioFormat = 1 (Linear PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export interface DecodedWavAudio {
  samples: Float32Array;
  sampleRate: number;
  durationMs: number;
}

/**
 * Decodes a RIFF PCM (16-bit or 32-bit float, mono or multi-channel downmixed to mono) WAV buffer,
 * safely skipping arbitrary intermediate chunks (such as iOS AVAudioRecorder `FLLR` or `LIST` chunks).
 */
export function decodeWavToMonoFloat32(wavBytes: Uint8Array): DecodedWavAudio {
  if (wavBytes.byteLength < 44) {
    throw new Error('音频数据过短，不是有效的 WAV 文件');
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  const wave = String.fromCharCode(
    view.getUint8(8),
    view.getUint8(9),
    view.getUint8(10),
    view.getUint8(11),
  );
  if (magic !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('无效的 WAV 文件头');
  }

  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = SENSEVOICE_SMALL_SAMPLE_RATE;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= wavBytes.byteLength) {
    const chunkId = String.fromCharCode(
      view.getUint8(pos),
      view.getUint8(pos + 1),
      view.getUint8(pos + 2),
      view.getUint8(pos + 3),
    );
    const chunkSize = view.getUint32(pos + 4, true);
    const bodyStart = pos + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= wavBytes.byteLength) {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = Math.max(1, view.getUint16(bodyStart + 2, true));
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, wavBytes.byteLength - bodyStart);
      break;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary)
    pos = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) {
    throw new Error('WAV 文件缺少 data 音频块');
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`暂不支持该 WAV 编码格式 (format=${audioFormat})`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * numChannels;
  if (frameSize <= 0) {
    throw new Error('无效的 WAV 采样位深');
  }
  const numFrames = Math.floor(dataSize / frameSize);
  const mono = new Float32Array(numFrames);

  for (let frame = 0; frame < numFrames; frame++) {
    let sum = 0;
    const frameBase = dataOffset + frame * frameSize;
    for (let ch = 0; ch < numChannels; ch++) {
      const samplePos = frameBase + ch * bytesPerSample;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sum += view.getFloat32(samplePos, true);
      } else if (bitsPerSample === 16) {
        sum += view.getInt16(samplePos, true) / 32768;
      } else if (bitsPerSample === 8) {
        sum += (view.getUint8(samplePos) - 128) / 128;
      } else if (bitsPerSample === 32) {
        sum += view.getInt32(samplePos, true) / 2147483648;
      }
    }
    mono[frame] = sum / numChannels;
  }

  const durationMs = sampleRate > 0 ? Math.round((numFrames / sampleRate) * 1000) : 0;
  return { samples: mono, sampleRate, durationMs };
}

/** Formats milliseconds into `m:ss` (e.g. `0:04`, `1:25`). */
export function formatRecordingDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec < 10 ? '0' : ''}${sec}`;
}

/** Formats byte counts into human-readable MB/KB labels (e.g. `228.5 MB`). */
export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}
