import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SYNTHETIC_AUDIO_LABEL } from './synthetic-audio';
import { loadSyntheticCall } from './synthetic-store';
import { encodeWav } from './wav';

const blobDir = mkdtempSync(path.join(os.tmpdir(), 'cue-synth-'));
afterAll(() => {
  rmSync(blobDir, { recursive: true, force: true });
});

const recording = {
  id: '6f1c1a52-6a43-4c55-9f0a-0d9e0f3f6c11',
  datasetId: 'gwenshap/sales-transcripts',
  externalId: 'modamart__0',
};

function writeCall(recordingId: string) {
  const dir = path.join(blobDir, 'synthetic', 'gwenshap', 'sales-transcripts', 'modamart__0');
  mkdirSync(dir, { recursive: true });
  const wav = encodeWav({
    sampleRate: 16_000,
    channels: [new Float32Array(160), new Float32Array(160)],
  });
  writeFileSync(path.join(dir, 'clean.wav'), wav);
  writeFileSync(path.join(dir, 'degraded.wav'), wav);
  writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      synthetic: true,
      label: SYNTHETIC_AUDIO_LABEL,
      source: { ...recording, recordingId, license: 'apache-2.0' },
      tts: {
        engine: 'e',
        voice: 'v',
        voiceLicense: 'CC BY 4.0',
        speakerIds: { rep: 1, prospect: 2 },
      },
      sampleRate: 16_000,
      channels: { rep: 0, prospect: 1 },
      gapMs: 600,
      durationMs: 10,
      variants: { clean: 'clean.wav', degraded: 'degraded.wav' },
      degradation: { description: 'x', snrDb: 20, seed: 1 },
      utterances: [{ idx: 0, speaker: 'rep', text: 'hi', speechStartMs: 0, speechEndMs: 10 }],
    }),
  );
  return dir;
}

describe('loadSyntheticCall', () => {
  it('returns null for a recording without synthetic audio (it replays from its transcript)', async () => {
    expect(
      await loadSyntheticCall(blobDir, { ...recording, externalId: 'none' }, 'clean'),
    ).toBeNull();
    expect(
      await loadSyntheticCall(blobDir, { ...recording, externalId: '..' }, 'clean'),
    ).toBeNull();
  });

  it('loads the manifest and the requested variant', async () => {
    const dir = writeCall(recording.id);
    const call = await loadSyntheticCall(blobDir, recording, 'degraded');
    expect(call?.audioPath).toBe(path.join(dir, 'degraded.wav'));
    expect(call?.audio.channels).toHaveLength(2);
    expect(call?.manifest.synthetic).toBe(true);
  });

  it('throws when the manifest belongs to another recording', async () => {
    writeCall('11111111-1111-4111-8111-111111111111');
    await expect(loadSyntheticCall(blobDir, recording, 'clean')).rejects.toThrow(/not 6f1c/);
  });
});
