import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../clock';
import type { SourceEvent } from './call-source';
import { SttSource, type SttFinalMeasurement } from './stt-source';
import type { SttProvider, SttResult } from './stt/provider';
import { SYNTHETIC_AUDIO_LABEL, type SyntheticAudioManifest } from './stt/synthetic-audio';

const SR = 16_000;
const T0 = 1_000_000;
const blobDir = path.resolve('/blobs');
const syntheticAudio = path.join(
  blobDir,
  'synthetic',
  'gwenshap',
  'sales-transcripts',
  'c1',
  'clean.wav',
);

function manifest(): SyntheticAudioManifest {
  return {
    version: 1,
    synthetic: true,
    label: SYNTHETIC_AUDIO_LABEL,
    source: {
      datasetId: 'gwenshap/sales-transcripts',
      license: 'apache-2.0',
      externalId: 'c1',
      recordingId: '6f1c1a52-6a43-4c55-9f0a-0d9e0f3f6c11',
    },
    tts: {
      engine: 'piper',
      voice: 'v',
      voiceLicense: 'CC BY 4.0',
      speakerIds: { rep: 1, prospect: 2 },
    },
    sampleRate: SR,
    channels: { rep: 0, prospect: 1 },
    gapMs: 600,
    durationMs: 3000,
    variants: { clean: 'clean.wav', degraded: 'degraded.wav' },
    degradation: { description: 'x', snrDb: 20, seed: 1 },
    utterances: [
      { idx: 0, speaker: 'rep', text: 'hello there', speechStartMs: 200, speechEndMs: 1000 },
      {
        idx: 1,
        speaker: 'prospect',
        text: 'tell me the price',
        speechStartMs: 1600,
        speechEndMs: 2400,
      },
    ],
  };
}

/** A provider that records what it is sent and lets the test emit results per speaker. */
function fakeProvider() {
  const sent = new Map<string, number>();
  const emitters = new Map<string, (r: SttResult) => void>();
  let closed = 0;
  const provider: SttProvider = {
    name: 'fake',
    settings: 'none',
    open: ({ label, onResult }) => {
      const speaker = label.split('/')[1] ?? '';
      sent.set(speaker, 0);
      emitters.set(speaker, onResult);
      return Promise.resolve({
        push: (s) => sent.set(speaker, (sent.get(speaker) ?? 0) + s.length),
        close: () => {
          closed++;
          return Promise.resolve();
        },
      });
    },
  };
  return {
    provider,
    sentMs: (speaker: string) => ((sent.get(speaker) ?? 0) / SR) * 1000,
    emit: (speaker: string, r: SttResult) => emitters.get(speaker)?.(r),
    closed: () => closed,
  };
}

async function setup(opts: { cloud?: boolean; audioPath?: string } = {}) {
  const clock = new FakeClock(T0);
  const fake = fakeProvider();
  const measurements: SttFinalMeasurement[] = [];
  const events: SourceEvent[] = [];
  const source = await SttSource.create({
    manifest: manifest(),
    audio: { sampleRate: SR, channels: [new Float32Array(3 * SR), new Float32Array(3 * SR)] },
    variant: 'clean',
    provider: fake.provider,
    cloud: opts.cloud ?? false,
    blobDir,
    audioPath: opts.audioPath ?? syntheticAudio,
    clock,
    onMeasurement: (m) => measurements.push(m),
  });
  source.on((e) => events.push(e));
  return { clock, fake, source, measurements, events };
}

const flush = () => new Promise<void>((r) => setImmediate(r));

describe('SttSource', () => {
  it('refuses to send non-synthetic audio to a cloud provider', async () => {
    const real = path.join(blobDir, 'liva-ai', 'real-sales', 'conversation-1.wav');
    await expect(setup({ cloud: true, audioPath: real })).rejects.toThrow(/isn't under/);
    // The same file with the local provider is allowed (audio stays on this machine).
    await expect(setup({ cloud: false, audioPath: real })).resolves.toBeDefined();
    await expect(setup({ cloud: true })).resolves.toBeDefined();
  });

  it('is 1x only, without seeking', async () => {
    const { source } = await setup();
    expect(source.kind).toBe('stt');
    expect(source.capabilities).toEqual({ seek: false, speeds: ['1x'] });
    source.setSpeed('2x');
    expect(source.speed).toBe('1x');
  });

  it('sends audio in real time, 20 ms chunks, on both channels', async () => {
    const { clock, fake, source } = await setup();
    source.start(0, '1x');
    clock.advance(1000);
    expect(fake.sentMs('rep')).toBe(1000);
    expect(fake.sentMs('prospect')).toBe(1000);
    expect(source.positionMs).toBe(1000);
    expect(source.stats().sendLatenessMs.every((l) => l === 0)).toBe(true);
  });

  it('measures endpointing from when the speech really ended to when the final arrived', async () => {
    const { clock, fake, source, measurements, events } = await setup();
    source.start(0, '1x');
    clock.advance(700);
    fake.emit('rep', { kind: 'interim', text: 'hello' });
    clock.advance(700); // 1400 ms of audio sent; the rep line ended at 1000 ms
    fake.emit('rep', { kind: 'final', text: 'hello there', via: 'endpoint' });
    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({
      speaker: 'rep',
      text: 'hello there',
      audioAtMs: 1400,
      finalAt: T0 + 1400,
      speechEndedAt: T0 + 1000,
      endpointingMs: 400,
      via: 'endpoint',
      match: { kind: 'line', lineIndex: 0 },
      line: { idx: 0, text: 'hello there' },
    });
    const transcript = events.filter((e) => e.type === 'interim' || e.type === 'final');
    expect(transcript).toEqual([
      {
        type: 'interim',
        speaker: 'rep',
        key: 'rep-stt-0',
        text: 'hello',
        startMs: 700,
        endMs: 700,
      },
      {
        type: 'final',
        speaker: 'rep',
        key: 'rep-stt-0',
        text: 'hello there',
        startMs: 700,
        endMs: 1400,
        confidence: null,
      },
    ]);
  });

  it('records an early split (final while the line is still being spoken) without a delay', async () => {
    const { clock, fake, source, measurements } = await setup();
    source.start(0, '1x');
    clock.advance(1900);
    fake.emit('prospect', { kind: 'final', text: 'tell me' });
    clock.advance(800);
    fake.emit('prospect', { kind: 'final', text: 'the price' });
    expect(measurements.map((m) => m.match.kind)).toEqual(['early', 'line']);
    expect(measurements[0]?.speechEndedAt).toBeNull();
    expect(measurements[1]?.endpointingMs).toBe(300);
  });

  it("doesn't count paused time: speech end maps to when that audio was actually sent", async () => {
    const { clock, fake, source, measurements } = await setup();
    source.start(0, '1x');
    clock.advance(500);
    source.pause();
    clock.advance(10_000);
    expect(fake.sentMs('rep')).toBe(500);
    source.resume();
    clock.advance(900); // audio 1400 ms; the line's end (1000 ms) was sent at T0 + 10500 + 500
    fake.emit('rep', { kind: 'final', text: 'hello there' });
    expect(measurements[0]?.speechEndedAt).toBe(T0 + 11_000);
    expect(measurements[0]?.endpointingMs).toBe(400);
  });

  it('ends after the audio, once the provider streams are closed, and counts unclosed lines', async () => {
    const { clock, fake, source, events } = await setup();
    source.start(0, '1x');
    clock.advance(3000);
    await flush();
    expect(fake.closed()).toBe(2);
    expect(events.at(-1)).toEqual({ type: 'ended' });
    expect(source.playing).toBe(false);
    expect(source.stats().unclosed).toEqual({ rep: 1, prospect: 1 });
  });

  it('starting later skips lines that already ended', async () => {
    const { clock, fake, source, measurements } = await setup();
    source.start(1500, '1x');
    clock.advance(1000); // audio 2500 ms
    fake.emit('prospect', { kind: 'final', text: 'tell me the price' });
    expect(source.stats().unclosed).toEqual({ rep: 0, prospect: 0 });
    expect(measurements[0]?.endpointingMs).toBe(100);
  });

  it('turns a provider error into a source error and pauses', async () => {
    const clock = new FakeClock(T0);
    let fail: ((e: Error) => void) | undefined;
    const provider: SttProvider = {
      name: 'x',
      settings: 'y',
      open: ({ onError }) => {
        fail = onError;
        return Promise.resolve({ push: () => undefined, close: () => Promise.resolve() });
      },
    };
    const source = await SttSource.create({
      manifest: manifest(),
      audio: { sampleRate: SR, channels: [new Float32Array(SR), new Float32Array(SR)] },
      variant: 'clean',
      provider,
      cloud: false,
      blobDir,
      audioPath: syntheticAudio,
      clock,
    });
    const events: SourceEvent[] = [];
    source.on((e) => events.push(e));
    source.start(0, '1x');
    fail?.(new Error('socket closed'));
    expect(source.playing).toBe(false);
    expect(events).toContainEqual({
      type: 'error',
      code: 'source_unavailable',
      message: 'socket closed',
      retryable: false,
    });
  });
});
