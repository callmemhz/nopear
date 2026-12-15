import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeMonoPcm16Wav } from '@nopear/core/asr';
import { SenseVoiceService } from './sensevoice';

describe('SenseVoiceService (sherpa-onnx-node)', () => {
  it('reports unready status for an empty temp directory', () => {
    const emptyDir = join(tmpdir(), `nopear-sv-empty-${Date.now()}`);
    const svc = new SenseVoiceService({ modelDir: emptyDir });
    const status = svc.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.downloading, false);
    assert.equal(status.modelId, 'sensevoice-small');
  });

  it('returns empty text cleanly for ultra-short silent clips', async () => {
    const svc = new SenseVoiceService();
    const tinyWav = encodeMonoPcm16Wav(new Float32Array(100), 16000);
    const res = await svc.transcribe(Buffer.from(tinyWav).toString('base64'));
    assert.equal(res.text, '');
  });

  it('transcribes real speech when local SenseVoiceSmall model is present', async (t) => {
    const defaultDir = join(homedir(), '.nopear', 'models', 'sensevoice-small');
    if (!existsSync(join(defaultDir, 'model.int8.onnx'))) {
      t.skip('Local SenseVoiceSmall model not downloaded on this machine');
      return;
    }
    const svc = new SenseVoiceService({ modelDir: defaultDir });
    assert.equal(svc.getStatus().ready, true);

    if (process.platform === 'darwin' && existsSync('/usr/bin/say') && existsSync('/opt/homebrew/bin/ffmpeg')) {
      const aiff = join(tmpdir(), `nopear-sv-ut-${Date.now()}.aiff`);
      const wav = join(tmpdir(), `nopear-sv-ut-${Date.now()}.wav`);
      try {
        execFileSync('/usr/bin/say', ['-v', 'Tingting', '-o', aiff, '测试本地语音输入']);
        execFileSync('/opt/homebrew/bin/ffmpeg', [
          '-y',
          '-loglevel',
          'error',
          '-i',
          aiff,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          wav,
        ]);
        const b64 = readFileSync(wav).toString('base64');
        const out = await svc.transcribe(b64);
        assert.ok(out.text.includes('语音') || out.text.includes('测试'), `unexpected transcription: ${out.text}`);
        assert.ok(out.durationMs > 500);
      } finally {
        rmSync(aiff, { force: true });
        rmSync(wav, { force: true });
      }
    }
  });
});
