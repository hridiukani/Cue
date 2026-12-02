import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cloudAudioViolation } from './audio-guard';
import { degradeTelephone, muLawRoundTrip, seededRandom, voicedRms, voicedSpan } from './signal';
import {
  SYNTHETIC_AUDIO_LABEL,
  type SyntheticAudioManifest,
  parseSyntheticManifest,
  syntheticCallDir,
} from './synthetic-audio';
import { decodeWav, encodeWav } from './wav';

const SR = 16_000;

function manifest(overrides: Partial<SyntheticAudioManifest> = {}): SyntheticAudioManifest {
  return {
    version: 1,
    synthetic: true,
    label: SYNTHETIC_AUDIO_LABEL,
    source: {
      datasetId: 'gwenshap/sales-transcripts',
      license: 'apache-2.0',
      externalId: 'modamart__0',
      recordingId: '6f1c1a52-6a43-4c55-9f0a-0d9e0f3f6c11',
    },
    tts: {
      engine: 'piper',
      voice: 'en_US-libritts_r-medium',
      voiceLicense: 'CC BY 4.0',
      speakerIds: { rep: 10, prospect: 200 },
    },
    sampleRate: SR,
    channels: { rep: 0, prospect: 1 },
    gapMs: 600,
    durationMs: 5000,
    variants: { clean: 'clean.wav', degraded: 'degraded.wav' },
    degradation: { description: 'x', snrDb: 20, seed: 1 },
    utterances: [
      { idx: 0, speaker: 'rep', text: 'Hi there.', speechStartMs: 500, speechEndMs: 1500 },
      { idx: 1, speaker: 'prospect', text: 'Hello.', speechStartMs: 2100, speechEndMs: 2800 },
    ],
    ...overrides,
  };
}

/** A tone burst between `fromS` and `toS` seconds, silence elsewhere. */
function burst(totalS: number, fromS: number, toS: number, amp = 0.5): Float32Array {
  const x = new Float32Array(Math.round(totalS * SR));
  for (let i = Math.round(fromS * SR); i < Math.round(toS * SR); i++) {
    x[i] = amp * Math.sin((2 * Math.PI * 440 * i) / SR);
  }
  return x;
}

describe('synthetic-audio manifest', () => {
  it('parses a valid manifest', () => {
    const m = manifest();
    expect(parseSyntheticManifest(JSON.stringify(m))).toEqual(m);
  });

  it('refuses a manifest that does not say it is synthetic', () => {
    expect(() =>
      parseSyntheticManifest(JSON.stringify({ ...manifest(), synthetic: false })),
    ).toThrow();
    const { label: _label, ...noLabel } = manifest();
    expect(() => parseSyntheticManifest(JSON.stringify(noLabel))).toThrow();
  });

  it('refuses overlapping lines and lines past the end of the audio', () => {
    const overlap = manifest({
      utterances: [
        { idx: 0, speaker: 'rep', text: 'a', speechStartMs: 0, speechEndMs: 1000 },
        { idx: 1, speaker: 'prospect', text: 'b', speechStartMs: 900, speechEndMs: 1200 },
      ],
    });
    expect(() => parseSyntheticManifest(JSON.stringify(overlap))).toThrow(/overlap/);
    const pastEnd = manifest({ durationMs: 2000 });
    expect(() => parseSyntheticManifest(JSON.stringify(pastEnd))).toThrow(/after the audio/);
  });

  it('builds call folders and rejects path traversal', () => {
    expect(syntheticCallDir('gwenshap/sales-transcripts', 'modamart__0')).toBe(
      'synthetic/gwenshap/sales-transcripts/modamart__0',
    );
    expect(() => syntheticCallDir('gwenshap/..', 'x')).toThrow();
    expect(() => syntheticCallDir('gwenshap', '..')).toThrow();
    expect(() => syntheticCallDir('gwenshap', 'a\\b')).toThrow();
  });
});

describe('cloudAudioViolation (no real call audio to third parties)', () => {
  const blobDir = path.resolve('/blobs');
  const ok = path.join(
    blobDir,
    'synthetic',
    'gwenshap',
    'sales-transcripts',
    'modamart__0',
    'clean.wav',
  );

  it('allows synthetic audio from a licensed dataset', () => {
    expect(cloudAudioViolation({ blobDir, audioPath: ok, manifest: manifest() })).toBeNull();
  });

  it('refuses audio outside the synthetic folder, e.g. the real-sales recordings', () => {
    const real = path.join(blobDir, 'liva-ai', 'real-sales', 'conversation-1.wav');
    expect(cloudAudioViolation({ blobDir, audioPath: real, manifest: manifest() })).toMatch(
      /isn't under/,
    );
    const sneaky = path.join(blobDir, 'synthetic', '..', 'liva-ai', 'real-sales', 'c.wav');
    expect(cloudAudioViolation({ blobDir, audioPath: sneaky, manifest: manifest() })).toMatch(
      /isn't under/,
    );
  });

  it('refuses audio without a manifest', () => {
    expect(cloudAudioViolation({ blobDir, audioPath: ok, manifest: null })).toMatch(/no synthetic/);
  });

  it('refuses a hand-built manifest that is not marked synthetic', () => {
    const fake = { ...manifest(), synthetic: false } as unknown as SyntheticAudioManifest;
    expect(cloudAudioViolation({ blobDir, audioPath: ok, manifest: fake })).toMatch(/synthetic/);
  });

  it('refuses audio derived from real-sales, even if synthetic', () => {
    const m = manifest({
      source: { ...manifest().source, datasetId: 'liva-ai/real-sales', license: 'apache-2.0' },
    });
    expect(cloudAudioViolation({ blobDir, audioPath: ok, manifest: m })).toMatch(/local-only/);
  });

  it('refuses audio from a dataset without an allowed license', () => {
    const m = manifest({ source: { ...manifest().source, license: 'unspecified' } });
    expect(cloudAudioViolation({ blobDir, audioPath: ok, manifest: m })).toMatch(
      /license unspecified/,
    );
  });
});

describe('wav codec', () => {
  it('round-trips two 16-bit channels', () => {
    const a = burst(0.1, 0, 0.1, 0.5);
    const b = burst(0.1, 0.05, 0.1, -0.25);
    const back = decodeWav(encodeWav({ sampleRate: SR, channels: [a, b] }));
    expect(back.sampleRate).toBe(SR);
    expect(back.channels).toHaveLength(2);
    for (const [orig, got] of [
      [a, back.channels[0]],
      [b, back.channels[1]],
    ] as const) {
      expect(got?.length).toBe(orig.length);
      for (let i = 0; i < orig.length; i += 97) expect(got?.[i]).toBeCloseTo(orig[i] ?? 0, 3);
    }
  });

  it('rejects files that are not 16-bit PCM WAV', () => {
    expect(() => decodeWav(Buffer.from('not a wav file at all'))).toThrow(/RIFF/);
    const wav = encodeWav({ sampleRate: SR, channels: [new Float32Array(10)] });
    wav.writeUInt16LE(32, 34); // claim 32-bit
    expect(() => decodeWav(wav)).toThrow(/16-bit/);
    const truncated = encodeWav({ sampleRate: SR, channels: [new Float32Array(10)] }).subarray(
      0,
      50,
    );
    expect(() => decodeWav(truncated)).toThrow(/past the end/);
  });
});

describe('voicedSpan (endpointing ground truth)', () => {
  it('finds speech start and end to within one 10 ms frame', () => {
    const span = voicedSpan(burst(2, 0.5, 1.23), SR);
    expect(span).not.toBeNull();
    expect(Math.abs((span?.start ?? 0) / SR - 0.5)).toBeLessThanOrEqual(0.01);
    expect(Math.abs((span?.end ?? 0) / SR - 1.23)).toBeLessThanOrEqual(0.01);
  });

  it('ignores a quiet tail 50 dB down', () => {
    const x = burst(2, 0.2, 1.0, 0.5);
    for (let i = Math.round(1.0 * SR); i < Math.round(1.8 * SR); i++) x[i] = 0.0015;
    expect((voicedSpan(x, SR)?.end ?? 0) / SR).toBeCloseTo(1.0, 1);
  });

  it('returns null for silence', () => {
    expect(voicedSpan(new Float32Array(SR), SR)).toBeNull();
  });
});

describe('degradeTelephone', () => {
  it('is reproducible from its seed and differs between seeds', () => {
    const x = burst(0.5, 0.1, 0.4);
    const a = degradeTelephone(x, { sampleRate: SR, snrDb: 20, seed: 7 });
    const b = degradeTelephone(x, { sampleRate: SR, snrDb: 20, seed: 7 });
    const c = degradeTelephone(x, { sampleRate: SR, snrDb: 20, seed: 8 });
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('keeps the timeline: same length, and speech still ends where it did', () => {
    const x = burst(2, 0.5, 1.2);
    // Noise far below the voiced threshold, so this checks the filters' alignment only.
    const y = degradeTelephone(x, { sampleRate: SR, snrDb: 70, seed: 1 });
    expect(y.length).toBe(x.length);
    const span = voicedSpan(y, SR);
    expect(Math.abs((span?.start ?? 0) / SR - 0.5)).toBeLessThanOrEqual(0.02);
    expect(Math.abs((span?.end ?? 0) / SR - 1.2)).toBeLessThanOrEqual(0.02);
  });

  it('adds noise at roughly the requested SNR', () => {
    const x = burst(1, 0, 1, 0.5); // all speech
    const y = degradeTelephone(x, { sampleRate: SR, snrDb: 20, seed: 3 });
    const silence = degradeTelephone(new Float32Array(SR), { sampleRate: SR, snrDb: 20, seed: 3 });
    expect(silence.every((v) => v === 0)).toBe(true); // no speech level, no noise reference
    let noise = 0;
    const band = degradeTelephone(x, { sampleRate: SR, snrDb: 200, seed: 3 }); // effectively no noise
    for (let i = 0; i < y.length; i++) noise += ((y[i] ?? 0) - (band[i] ?? 0)) ** 2;
    const snr = 20 * Math.log10(voicedRms(x, SR) / Math.sqrt(noise / y.length));
    expect(snr).toBeGreaterThan(18);
    expect(snr).toBeLessThan(22);
  });

  it('mu-law round trip stays close and keeps sign', () => {
    for (const v of [-0.9, -0.1, -0.001, 0, 0.002, 0.3, 1]) {
      const r = muLawRoundTrip(v);
      expect(Math.sign(r)).toBe(Math.sign(v));
      expect(Math.abs(r - v)).toBeLessThan(Math.max(0.002, Math.abs(v) * 0.05));
    }
  });

  it('seeded random is in [0, 1)', () => {
    const r = seededRandom(42);
    for (let i = 0; i < 1000; i++) {
      const v = r();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
