declare module 'sherpa-onnx-node' {
  export interface OfflineSenseVoiceConfig {
    model: string;
    language?: string;
    useInverseTextNormalization?: number;
  }

  export interface OfflineRecognizerConfig {
    featConfig?: {
      sampleRate?: number;
      featureDim?: number;
    };
    modelConfig: {
      senseVoice?: OfflineSenseVoiceConfig;
      tokens: string;
      numThreads?: number;
      debug?: number | boolean;
      provider?: string;
    };
  }

  export interface OfflineRecognizerResult {
    text: string;
    lang?: string;
    emotion?: string;
    event?: string;
    tokens?: string[];
    timestamps?: number[];
  }

  export class OfflineStream {
    acceptWaveform(waveform: { sampleRate: number; samples: Float32Array }): void;
  }

  export class OfflineRecognizer {
    constructor(config: OfflineRecognizerConfig);
    static createAsync(config: OfflineRecognizerConfig): Promise<OfflineRecognizer>;
    createStream(hotwords?: string): OfflineStream;
    decode(stream: OfflineStream): void;
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>;
    getResult(stream: OfflineStream): OfflineRecognizerResult;
  }

  export function readWave(filename: string): { samples: Float32Array; sampleRate: number };
  export function writeWave(
    filename: string,
    wave: { samples: Float32Array; sampleRate: number },
  ): boolean;
  export const version: string;
  export const onnxruntimeVersion: string;
}
