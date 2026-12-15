import { describe, it, expect } from 'vitest';
import {
  cleanSenseVoiceText,
  mergeTranscribedText,
  encodeMonoPcm16Wav,
  decodeWavToMonoFloat32,
  formatRecordingDuration,
  formatModelBytes,
  SENSEVOICE_SMALL_FILES,
} from './asr';

describe('SenseVoice shared ASR core helpers', () => {
  it('cleanSenseVoiceText strips emotion/lang/event tags and normalizes spaces', () => {
    expect(
      cleanSenseVoiceText('<|zh|><|NEUTRAL|><|Speech|><|withitn|>你好，帮我看一下这个 bug。'),
    ).toBe('你好，帮我看一下这个 bug。');
    expect(cleanSenseVoiceText('  <|en|><|HAPPY|>  hello   world  ')).toBe('hello world');
    expect(cleanSenseVoiceText('')).toBe('');
  });

  it('mergeTranscribedText inserts cleanly for CJK and ASCII boundaries', () => {
    expect(mergeTranscribedText('', '你好世界')).toEqual({
      text: '你好世界',
      cursor: 4,
    });
    expect(mergeTranscribedText('先看一下', '这个文件')).toEqual({
      text: '先看一下这个文件',
      cursor: 8,
    });
    expect(mergeTranscribedText('run', 'npm test')).toEqual({
      text: 'run npm test',
      cursor: 12,
    });
    expect(mergeTranscribedText('请帮我修改这里的代码', '语音模块', 5, 7)).toEqual({
      text: '请帮我修改语音模块的代码',
      cursor: 9,
    });
  });

  it('encodeMonoPcm16Wav & decodeWavToMonoFloat32 round-trip 16kHz PCM audio accurately', () => {
    const input = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
    const wav = encodeMonoPcm16Wav(input, 16000);
    expect(wav.byteLength).toBe(44 + input.length * 2);

    const decoded = decodeWavToMonoFloat32(wav);
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.samples.length).toBe(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(Math.abs(decoded.samples[i]! - input[i]!)).toBeLessThan(0.001);
    }
  });

  it('decodeWavToMonoFloat32 skips iOS AVAudioRecorder FLLR padding chunks before data', () => {
    const base = encodeMonoPcm16Wav(new Float32Array([0.25, -0.25]), 16000);
    const fillerChunk = new Uint8Array(8 + 12);
    fillerChunk.set([0x46, 0x4c, 0x4c, 0x52], 0); // 'FLLR'
    new DataView(fillerChunk.buffer).setUint32(4, 12, true);

    const withFiller = new Uint8Array(base.byteLength + fillerChunk.byteLength);
    withFiller.set(base.subarray(0, 36), 0);
    withFiller.set(fillerChunk, 36);
    withFiller.set(base.subarray(36), 36 + fillerChunk.byteLength);
    new DataView(withFiller.buffer).setUint32(4, withFiller.byteLength - 8, true);

    const decoded = decodeWavToMonoFloat32(withFiller);
    expect(decoded.samples.length).toBe(2);
    expect(Math.abs(decoded.samples[0]! - 0.25)).toBeLessThan(0.001);
    expect(Math.abs(decoded.samples[1]! + 0.25)).toBeLessThan(0.001);
  });

  it('formats durations and byte sizes consistently', () => {
    expect(formatRecordingDuration(0)).toBe('0:00');
    expect(formatRecordingDuration(4200)).toBe('0:04');
    expect(formatRecordingDuration(85_900)).toBe('1:25');
    expect(formatModelBytes(239_233_841)).toBe('228.2 MB');
    expect(SENSEVOICE_SMALL_FILES).toHaveLength(2);
  });
});
