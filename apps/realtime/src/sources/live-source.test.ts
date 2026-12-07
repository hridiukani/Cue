import { describe, expect, it } from 'vitest';
import { FakeClock } from '../clock';
import type { SourceEvent } from './call-source';
import {
  LIVE_BACKLOG_WARN_BYTES,
  LIVE_RETRY_AFTER_MS,
  LiveSource,
  type LiveFinalMeasurement,
  liveTurnEnd,
} from './live-source';
import type { SttProvider, SttResult } from './stt/provider';

const T0 = 1_000_000;
const FRAME = 640; // 20 ms of 16 kHz PCM16
/** A frame at about -6 dBFS (square wave of +-0.5). */
const LOUD = (() => {
  const b = new Uint8Array(FRAME);
  const v = new DataView(b.buffer);
  for (let i = 0; i < FRAME / 2; i++) v.setInt16(i * 2, i % 2 ? 16384 : -16384, true);
  return b;
})();
/** Room noise at about -42 dBFS: above SILENCE_DB (-45), below ONSET_DB (-40). */
const NOISE = (() => {
  const b = new Uint8Array(FRAME);
  const v = new DataView(b.buffer);
  for (let i = 0; i < FRAME / 2; i++) v.setInt16(i * 2, i % 2 ? 260 : -260, true);
  return b;
})();

/** A provider whose streams record what they get; the test drives results and errors. */
function fakeProvider(opts: { failOpen?: boolean } = {}) {
  const streams: {
    bytes: number;
    flushes: number;
    closed: boolean;
    backlog: number;
    emit: (r: SttResult) => void;
    fail: (e: Error) => void;
  }[] = [];
  const provider: SttProvider = {
    name: 'fake (cloud)',
    settings: 'endpointing=300ms',
    open: ({ onResult, onError }) => {
      if (opts.failOpen) return Promise.reject(new Error('refused'));
      const s = {
        bytes: 0,
        flushes: 0,
        closed: false,
        backlog: 0,
        emit: onResult,
        fail: onError,
      };
      streams.push(s);
      return Promise.resolve({
        push: () => {
          throw new Error('live audio must go through pushPcm16');
        },
        pushPcm16: (pcm: Uint8Array) => {
          s.bytes += pcm.byteLength;
        },
        flush: () => {
          s.flushes++;
        },
        bufferedBytes: () => s.backlog,
        close: () => {
          s.closed = true;
          return Promise.resolve();
        },
      });
    },
  };
  return { provider, streams };
}

async function setup(opts: { startPositionMs?: number; failOpen?: boolean } = {}) {
  const clock = new FakeClock(T0);
  const fake = fakeProvider(opts);
  const measurements: LiveFinalMeasurement[] = [];
  const backlogs: number[] = [];
  const source = new LiveSource({
    provider: fake.provider,
    clock,
    label: 'test',
    ...(opts.startPositionMs !== undefined ? { startPositionMs: opts.startPositionMs } : {}),
    onMeasurement: (m) => measurements.push(m),
    onBacklog: (b) => backlogs.push(b),
  });
  const events: SourceEvent[] = [];
  source.on((e) => events.push(e));
  source.start(opts.startPositionMs ?? 0, '1x');
  await Promise.resolve(); // let the stream open
  await Promise.resolve();
  /** Send `n` 20 ms frames, one every 20 ms of clock time (silent, or a loud tone). */
  const talk = (n: number, loud = false) => {
    for (let i = 0; i < n; i++) {
      clock.advance(20);
      source.pushAudio(loud ? LOUD : new Uint8Array(FRAME));
    }
  };
  /** Send `n` frames of room noise (never quiet enough to re-arm on silence alone). */
  const hum = (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.advance(20);
      source.pushAudio(NOISE);
    }
  };
  const finals = () => events.filter((e) => e.type === 'final');
  return { clock, source, events, measurements, backlogs, talk, hum, finals, ...fake };
}

describe('LiveSource', () => {
  it('is a real-time live source with no duration and no seeking', async () => {
    const { source } = await setup();
    expect(source.kind).toBe('live');
    expect(source.durationMs).toBeNull();
    expect(source.capabilities).toEqual({ seek: false, speeds: ['1x'] });
    expect(source.playing).toBe(true);
  });

  it('forwards PCM16 frames as they come and counts only audio sent to the provider', async () => {
    const { source, streams, talk, events } = await setup();
    talk(50); // 1 s
    expect(streams[0]?.bytes).toBe(50 * FRAME);
    expect(source.positionMs).toBe(1000);
    expect(events).toContainEqual({ type: 'position', positionMs: 1000 });
  });

  it('drops audio while paused (it neither reaches the provider nor moves the timeline)', async () => {
    const { source, streams, talk } = await setup();
    talk(10);
    source.pause();
    talk(10);
    expect(streams[0]?.bytes).toBe(10 * FRAME);
    expect(source.positionMs).toBe(200);
    expect(source.droppedMs).toBe(200);
  });

  it('maps provider times to the session timeline and measures when speech ended', async () => {
    const { source, streams, talk, events, measurements, clock } = await setup();
    talk(100); // 2 s of audio; frame k (0-based) covers [20k, 20k+20) ms and arrives at T0+20(k+1)
    streams[0]?.emit({ kind: 'interim', text: 'how much' });
    talk(25); // 0.5 s more
    streams[0]?.emit({
      kind: 'final',
      text: 'how much is it',
      via: 'speech_final',
      startMs: 400,
      speechEndMs: 1810,
    });
    const interim = events.find((e) => e.type === 'interim');
    const final = events.find((e) => e.type === 'final');
    expect(interim).toMatchObject({ speaker: 'rep', text: 'how much', endMs: 2000 });
    expect(final).toMatchObject({
      speaker: 'rep',
      text: 'how much is it',
      startMs: 400,
      endMs: 1810,
      confidence: null,
    });
    if (final?.type !== 'final' || interim?.type !== 'interim') throw new Error('no final');
    expect(final.key).toBe(interim.key);
    // 1810 ms is inside the frame [1800, 1820) that arrived at T0 + 1820: speech ended at T0 + 1810.
    expect(measurements).toEqual([
      {
        key: final.key,
        speaker: 'rep',
        via: 'speech_final',
        startMs: 400,
        endMs: 1810,
        speechEndedAt: T0 + 1810,
        finalAt: clock.now(),
        endpointingMs: clock.now() - (T0 + 1810),
        providerBacklogBytes: 0,
        firstInterimAt: T0 + 2000,
        providerStartAt: T0 + 401,
        firstWordToInterimMs: 2000 - 401,
        onsetAt: null, // silence: no loudness onset
        onsetToInterimMs: null,
        endedBy: 'endpointing',
        switchToFinalMs: null,
      },
    ]);
    expect(source.takeMeasurement(final.key)).toEqual(measurements[0]);
    expect(source.takeMeasurement(final.key)).toBeNull();
  });

  it('on a speaker switch, flushes the provider and gives the pending turn to the old role', async () => {
    const { source, streams, talk, finals } = await setup();
    talk(50); // rep speaks for 1 s
    expect(source.setSpeaker('prospect')).toBe(true);
    expect(source.setSpeaker('prospect')).toBe(false);
    expect(streams[0]?.flushes).toBe(1);
    // The flushed rep turn arrives after the switch; its speech started at 100 ms.
    streams[0]?.emit({
      kind: 'final',
      text: 'hi there',
      via: 'finalize',
      startMs: 100,
      speechEndMs: 900,
    });
    talk(50);
    streams[0]?.emit({
      kind: 'final',
      text: 'what does it cost',
      startMs: 1100,
      speechEndMs: 1900,
    });
    expect(finals().map((f) => [f.speaker, f.text])).toEqual([
      ['rep', 'hi there'],
      ['prospect', 'what does it cost'],
    ]);
  });

  it('labels interims with the role active when the turn began', async () => {
    const { source, streams, talk, events } = await setup();
    source.setSpeaker('prospect');
    talk(10);
    streams[0]?.emit({ kind: 'interim', text: 'so' });
    expect(events.find((e) => e.type === 'interim')).toMatchObject({ speaker: 'prospect' });
  });

  it('closes the stream on pause (its last final still arrives) and opens a new one on resume', async () => {
    const { source, streams, talk, finals } = await setup();
    talk(50);
    source.pause();
    expect(streams[0]?.closed).toBe(true);
    streams[0]?.emit({ kind: 'final', text: 'one', startMs: 0, speechEndMs: 800 });
    source.resume();
    await Promise.resolve();
    await Promise.resolve();
    expect(streams).toHaveLength(2);
    talk(50);
    // The new stream counts from its own first frame: its 300 ms is the session's 1300 ms.
    streams[1]?.emit({ kind: 'final', text: 'two', startMs: 300, speechEndMs: 700 });
    expect(finals().map((f) => [f.text, f.startMs, f.endMs])).toEqual([
      ['one', 0, 800],
      ['two', 1300, 1700],
    ]);
  });

  it('continues the timeline when resuming a session', async () => {
    const { source, streams, talk, finals } = await setup({ startPositionMs: 60_000 });
    talk(50);
    expect(source.positionMs).toBe(61_000);
    streams[0]?.emit({ kind: 'final', text: 'back', startMs: 100, speechEndMs: 500 });
    expect(finals()[0]).toMatchObject({ startMs: 60_100, endMs: 60_500 });
  });

  it('falls back to its own timing when the provider gives no timestamps', async () => {
    const { streams, talk, finals, measurements } = await setup();
    talk(10);
    streams[0]?.emit({ kind: 'interim', text: 'uh' });
    talk(10);
    streams[0]?.emit({ kind: 'final', text: 'uh huh' });
    expect(finals()[0]).toMatchObject({ startMs: 200, endMs: 400 });
    expect(measurements[0]).toMatchObject({ speechEndedAt: null, endpointingMs: null, via: null });
  });

  it('reopens a failed stream once, silently, then pauses with a retryable error', async () => {
    const { source, streams, talk, events, clock } = await setup();
    talk(5);
    streams[0]?.fail(new Error('socket closed'));
    expect(streams[0]?.closed).toBe(true);
    talk(5); // dropped while reconnecting
    expect(source.droppedMs).toBe(100);
    clock.advance(LIVE_RETRY_AFTER_MS);
    await Promise.resolve();
    await Promise.resolve();
    expect(streams).toHaveLength(2);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    streams[1]?.fail(new Error('socket closed again'));
    expect(source.playing).toBe(false);
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        code: 'source_unavailable',
        message: expect.stringContaining('Press Resume') as string,
        retryable: true,
      },
    ]);
    // Resume (the browser's "Retry") opens a fresh stream.
    source.resume();
    await Promise.resolve();
    await Promise.resolve();
    expect(streams).toHaveLength(3);
  });

  it('reports a provider that refuses to open as a retryable error after one retry', async () => {
    const { events, clock } = await setup({ failOpen: true });
    await Promise.resolve();
    clock.advance(LIVE_RETRY_AFTER_MS);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('reports a growing provider backlog once per episode', async () => {
    const { streams, talk, backlogs } = await setup();
    const s = streams[0];
    if (!s) throw new Error('no stream');
    s.backlog = LIVE_BACKLOG_WARN_BYTES + 1;
    talk(3);
    s.backlog = 0;
    talk(1);
    s.backlog = LIVE_BACKLOG_WARN_BYTES + 5;
    talk(1);
    expect(backlogs).toEqual([LIVE_BACKLOG_WARN_BYTES + 1, LIVE_BACKLOG_WARN_BYTES + 5]);
  });

  it('closes the stream on close() and ignores audio afterwards', async () => {
    const { source, streams, talk } = await setup();
    talk(5);
    await source.close();
    expect(streams[0]?.closed).toBe(true);
    talk(5);
    expect(streams[0]?.bytes).toBe(5 * FRAME);
  });

  it("measures the first interim from the provider's first word (primary) and the loudness onset", async () => {
    const { streams, talk, measurements } = await setup();
    talk(25); // 500 ms of silence
    talk(10, true); // speech starts at frame 25: [500, 520) arrived at T0 + 520, so onset = T0 + 500
    talk(10, true);
    streams[0]?.emit({ kind: 'interim', text: 'so' }); // at T0 + 900
    talk(15);
    streams[0]?.emit({ kind: 'final', text: 'so yes', startMs: 520, speechEndMs: 900 });
    expect(measurements[0]).toMatchObject({
      onsetAt: T0 + 500,
      firstInterimAt: T0 + 900,
      providerStartAt: T0 + 521,
      firstWordToInterimMs: 379,
      onsetToInterimMs: 400,
    });
  });

  it('re-arms the onset at every final, even when the room never goes below -45 dBFS', async () => {
    const { streams, talk, hum, measurements } = await setup();
    talk(25);
    talk(10, true); // first turn: onset T0 + 500
    streams[0]?.emit({ kind: 'interim', text: 'one' });
    hum(10);
    streams[0]?.emit({
      kind: 'final',
      text: 'one',
      via: 'speech_final',
      startMs: 500,
      speechEndMs: 700,
    });
    hum(20); // 400 ms of room noise at -42 dBFS: silence alone would never re-arm
    talk(10, true); // second turn starts at [1300, 1320), arrived at T0 + 1320
    streams[0]?.emit({ kind: 'interim', text: 'two' });
    streams[0]?.emit({
      kind: 'final',
      text: 'two',
      via: 'speech_final',
      startMs: 1300,
      speechEndMs: 1500,
    });
    expect(measurements.map((m) => m.onsetAt)).toEqual([T0 + 500, T0 + 1300]);
  });

  it("starts the new role's onset at a mid-turn switch and keeps it through the Finalize answer", async () => {
    const { source, streams, talk, measurements, clock } = await setup();
    talk(10, true); // the rep talking
    streams[0]?.emit({ kind: 'interim', text: 'how many' });
    source.setSpeaker('prospect'); // still talking: [200, 220) is the prospect's first frame
    const firstProspectFrame = clock.now();
    talk(3, true);
    streams[0]?.emit({
      kind: 'final',
      text: 'how many',
      via: 'finalize',
      startMs: 0,
      speechEndMs: 190,
    });
    talk(10, true);
    streams[0]?.emit({ kind: 'interim', text: 'about forty' });
    streams[0]?.emit({
      kind: 'final',
      text: 'about forty',
      via: 'speech_final',
      startMs: 200,
      speechEndMs: 400,
    });
    expect(measurements.map((m) => [m.speaker, m.endedBy, m.onsetAt])).toEqual([
      ['rep', 'key_press', T0],
      ['prospect', 'endpointing', firstProspectFrame],
    ]);
  });

  it('buckets each final by what ended the turn', () => {
    expect(liveTurnEnd('speech_final')).toBe('endpointing');
    expect(liveTurnEnd('utterance_end')).toBe('endpointing');
    expect(liveTurnEnd('finalize')).toBe('key_press');
    expect(liveTurnEnd('flush')).toBe('other'); // the stream closed on pause
    expect(liveTurnEnd(undefined)).toBe('other');
  });

  it('does not count a pause inside speech shorter than 300 ms as a new onset', async () => {
    const { streams, talk, measurements } = await setup();
    talk(20);
    talk(5, true); // onset at T0 + 400
    talk(10); // 200 ms dip
    talk(5, true);
    streams[0]?.emit({ kind: 'interim', text: 'hm' });
    streams[0]?.emit({ kind: 'final', text: 'hm ok' });
    expect(measurements[0]?.onsetAt).toBe(T0 + 400);
  });

  it('times a mid-turn speaker switch until its final, and ignores switches between turns', async () => {
    const { source, streams, talk, measurements, clock } = await setup();
    talk(10);
    source.setSpeaker('prospect'); // no turn in progress: not timed
    streams[0]?.emit({ kind: 'interim', text: 'what' });
    talk(5);
    const switchedAt = clock.now();
    source.setSpeaker('rep'); // mid-turn
    clock.advance(180);
    streams[0]?.emit({
      kind: 'final',
      text: 'what is it',
      via: 'finalize',
      startMs: 0,
      speechEndMs: 250,
    });
    talk(5);
    streams[0]?.emit({ kind: 'final', text: 'it is a tool', startMs: 400, speechEndMs: 600 });
    expect(measurements.map((m) => [m.via, m.switchToFinalMs])).toEqual([
      ['finalize', clock.now() - 100 - switchedAt],
      [null, null],
    ]);
  });

  it('keeps no audio: measurements are numbers and labels only', async () => {
    const { streams, talk, measurements } = await setup();
    talk(20);
    streams[0]?.emit({ kind: 'final', text: 'hello', startMs: 0, speechEndMs: 300 });
    for (const value of Object.values(measurements[0] ?? {})) {
      expect(['number', 'string'].includes(typeof value) || value === null).toBe(true);
    }
    expect(Object.keys(measurements[0] ?? {})).not.toContain('text');
  });
});
