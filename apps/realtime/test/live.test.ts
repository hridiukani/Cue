import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDb,
  createLiveSession,
  type Db,
  getSession,
  listSessionUtterances,
  schema,
} from '@cue/db';
import type { LlmClient } from '@cue/suggest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { LIVE_RESULTS_LABEL } from '../src/session/session-manager';
import { fakeLiveStt } from './fixtures/fake-live-provider';
import { Client, makeUser, startServer } from './helpers';

/**
 * Live microphone mode end to end, offline: a real realtime server with
 * CUE_LIVE_MIC=on, real WebSocket clients sending binary PCM frames, Postgres,
 * a fake speech-to-text provider module (no network) and a fake model.
 */

const FRAME = Buffer.alloc(640); // 20 ms of 16 kHz PCM16 silence
const providerModule = fileURLToPath(new URL('./fixtures/fake-live-provider.ts', import.meta.url));

/** A model that answers at once with a fixed line. */
const llm: LlmClient = {
  name: 'fake',
  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream() {
    yield 'Ask what budget ';
    yield 'they have in mind.';
  },
};

let db: Db;
let closeDb: () => Promise<void>;
let resultsDir: string;

const liveEnv = (extra: Record<string, string> = {}) => ({
  CUE_LIVE_MIC: 'on',
  DEEPGRAM_API_KEY: 'dg-test-not-a-real-key',
  STT_PROVIDER_MODULE: providerModule,
  LIVE_RESULTS_DIR: resultsDir,
  ...extra,
});

beforeAll(() => {
  ({ db, close: closeDb } = createDb(inject('testDatabaseUrl')));
});
afterAll(() => closeDb());
beforeEach(() => {
  resultsDir = mkdtempSync(path.join(tmpdir(), 'cue-live-'));
  fakeLiveStt().streams.length = 0;
});

const stream = (i: number) => {
  const s = fakeLiveStt().streams[i];
  if (!s) throw new Error(`no provider stream ${String(i)}`);
  return s;
};
const waitUntil = async (pred: () => boolean, label: string) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 5000) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const measurements = () => {
  const file = path.join(resultsDir, 'live-measurements.jsonl');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
};

async function startLive(url: string) {
  const user = await makeUser(db);
  const c = await new Client(url).hello(user);
  c.send({ type: 'startLive' });
  await c.waitFor(() => c.of('liveSession').length === 1, 'liveSession');
  await waitUntil(() => fakeLiveStt().streams.length === 1, 'provider stream');
  return { c, user, sessionId: c.of('liveSession')[0]?.sessionId ?? '' };
}

describe('with live microphone mode off (the default)', () => {
  it('treats an existing live session as not found, and loads no provider', async () => {
    const { server, url } = await startServer(db, { llm });
    try {
      const user = await makeUser(db);
      const live = await createLiveSession(db, user);
      if (!live) throw new Error('no live session');
      const c = await new Client(url).hello(user);
      c.send({ type: 'resume', sessionId: live.id });
      expect(await c.closed).toBe(4404);
      expect(fakeLiveStt().streams).toHaveLength(0);
    } finally {
      await server.app.close();
    }
  });
});

describe('live microphone mode', () => {
  it('streams mic frames to the provider, saves finals before sending them, and suggests after a prospect line', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const { c, user, sessionId } = await startLive(url);
      expect(c.of('liveSession')[0]).toMatchObject({
        speaker: 'rep',
        sttProvider: 'fake-live (test)',
        capabilities: { seek: false, speeds: ['1x'] },
        suggestions: { available: true },
      });
      expect(c.of('state').at(-1)).toMatchObject({ state: 'playing' });

      for (let i = 0; i < 50; i++) c.sendBinary(FRAME); // 1 s
      await waitUntil(() => stream(0).frames === 50, 'frames at the provider');
      stream(0).emit({ kind: 'interim', text: 'so tell me' });
      await c.waitFor(() => c.of('interim').length === 1, 'interim');
      expect(c.of('interim')[0]).toMatchObject({ speaker: 'rep', text: 'so tell me' });

      c.send({ type: 'setSpeaker', speaker: 'prospect' });
      await c.waitFor(() => c.of('speaker').length === 1, 'speaker');
      expect(c.of('speaker')[0]?.speaker).toBe('prospect');
      expect(stream(0).flushes).toBe(1);
      // The flushed rep turn (its speech started before the switch).
      stream(0).emit({
        kind: 'final',
        text: 'so tell me about it',
        via: 'finalize',
        startMs: 100,
        speechEndMs: 900,
      });
      for (let i = 0; i < 50; i++) c.sendBinary(FRAME);
      await waitUntil(() => stream(0).frames === 100, 'more frames');
      stream(0).emit({
        kind: 'final',
        text: 'How much does it cost per seat?',
        via: 'speech_final',
        startMs: 1100,
        speechEndMs: 1850,
      });
      await c.waitFor(() => c.of('suggestionCompleted').length === 1, 'suggestion');

      const finals = c.of('final');
      expect(finals.map((f) => [f.speaker, f.text, f.startMs, f.endMs])).toEqual([
        ['rep', 'so tell me about it', 100, 900],
        ['prospect', 'How much does it cost per seat?', 1100, 1850],
      ]);
      // Saved (as a live session) before it was sent: the ids are real rows.
      const saved = await listSessionUtterances(db, user, sessionId, 'live');
      expect(saved.map((u) => u.id)).toEqual(finals.map((f) => f.utteranceId));
      expect(await getSession(db, user, sessionId)).toBeNull(); // invisible to replay code
      expect(c.of('suggestionCompleted')[0]?.text).toBe('Ask what budget they have in mind.');

      // Timing results: numbers and labels, keyed to the saved utterance, no text, no audio.
      await waitUntil(() => measurements().length === 2, 'measurements');
      const prospectRow = measurements().find((m) => m.speaker === 'prospect');
      expect(prospectRow).toMatchObject({
        label: LIVE_RESULTS_LABEL,
        provider: 'fake-live (test)',
        sessionId,
        utteranceId: finals[1]?.utteranceId,
        via: 'speech_final',
        startMs: 1100,
        endMs: 1850,
      });
      expect(typeof prospectRow?.speechEndedAt).toBe('number');
      expect(prospectRow).not.toHaveProperty('text');
      c.close();
    } finally {
      await server.app.close();
    }
  });

  it('closes on an oversized or odd-length frame, and on audio faster than real time', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const big = (await startLive(url)).c;
      big.sendBinary(Buffer.alloc(8192));
      expect(await big.closed).toBe(4413);

      fakeLiveStt().streams.length = 0;
      const odd = (await startLive(url)).c;
      odd.sendBinary(Buffer.alloc(641));
      expect(await odd.closed).toBe(4413);

      fakeLiveStt().streams.length = 0;
      const flood = (await startLive(url)).c;
      for (let i = 0; i < 600; i++) flood.sendBinary(FRAME); // 12 s of audio at once
      expect(await flood.closed).toBe(4430);
    } finally {
      await server.app.close();
    }
  });

  it('refuses audio when no live session is running, even with live mode on', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const c = await new Client(url).hello(await makeUser(db));
      c.sendBinary(FRAME);
      expect(await c.closed).toBe(4401);
    } finally {
      await server.app.close();
    }
  });

  it('after a dropped socket, resumes paused with the saved lines and reopens the mic only on play', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const { c, user, sessionId } = await startLive(url);
      for (let i = 0; i < 25; i++) c.sendBinary(FRAME);
      await waitUntil(() => stream(0).frames === 25, 'frames');
      stream(0).emit({ kind: 'final', text: 'hello there', startMs: 0, speechEndMs: 400 });
      await c.waitFor(() => c.of('final').length === 1, 'final');
      c.close();
      await c.closed;
      await waitUntil(() => stream(0).closed, 'provider stream closed on disconnect');

      const again = await new Client(url).hello(user);
      again.send({ type: 'resume', sessionId });
      await again.waitFor(() => again.of('snapshot').length === 1, 'snapshot');
      expect(again.of('liveSession')[0]?.sessionId).toBe(sessionId);
      expect(again.of('snapshot')[0]?.utterances.map((u) => u.text)).toEqual(['hello there']);
      expect(again.of('state').at(-1)).toMatchObject({ state: 'paused', positionMs: 500 });
      expect(fakeLiveStt().streams).toHaveLength(1); // not reopened by itself

      again.send({ type: 'play' });
      await waitUntil(() => fakeLiveStt().streams.length === 2, 'new provider stream');
      for (let i = 0; i < 5; i++) again.sendBinary(FRAME);
      await waitUntil(() => stream(1).frames === 5, 'frames after resume');
      again.close();
    } finally {
      await server.app.close();
    }
  });

  it('pauses with a retryable error when the provider fails twice, and Resume reopens it', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const { c } = await startLive(url);
      stream(0).fail(new Error('socket closed'));
      await waitUntil(() => fakeLiveStt().streams.length === 2, 'automatic reopen');
      stream(1).fail(new Error('socket closed again'));
      await c.waitFor(() => c.of('status').some((s) => s.code === 'source_error'), 'source_error');
      expect(c.of('status').find((s) => s.code === 'source_error')).toMatchObject({
        level: 'error',
        retryable: true,
      });
      expect(c.of('state').at(-1)?.state).toBe('paused');
      c.send({ type: 'play' });
      await waitUntil(() => fakeLiveStt().streams.length === 3, 'reopened on Resume');
      c.close();
    } finally {
      await server.app.close();
    }
  });

  it('stops suggesting at the per-session limit and says so', async () => {
    const { server, url } = await startServer(db, {
      llm,
      env: liveEnv({ LIVE_MAX_SUGGESTIONS: '1' }),
    });
    try {
      const { c } = await startLive(url);
      c.send({ type: 'setSpeaker', speaker: 'prospect' });
      for (let i = 0; i < 100; i++) c.sendBinary(FRAME);
      await waitUntil(() => stream(0).frames === 100, 'frames');
      stream(0).emit({
        kind: 'final',
        text: 'What does onboarding look like?',
        startMs: 0,
        speechEndMs: 800,
      });
      await c.waitFor(() => c.of('suggestionCompleted').length === 1, 'first suggestion');
      stream(0).emit({
        kind: 'final',
        text: 'And who else uses it today?',
        startMs: 1000,
        speechEndMs: 1900,
      });
      await c.waitFor(() => c.of('status').some((s) => s.code === 'suggestion_cap'), 'cap status');
      expect(c.of('suggestionStarted')).toHaveLength(1);
      c.close();
    } finally {
      await server.app.close();
    }
  });

  it('stores only transcript text for a live session: one row per final, nothing else', async () => {
    const { server, url } = await startServer(db, { llm, env: liveEnv() });
    try {
      const { c, sessionId } = await startLive(url);
      for (let i = 0; i < 25; i++) c.sendBinary(FRAME);
      await waitUntil(() => stream(0).frames === 25, 'frames');
      stream(0).emit({ kind: 'final', text: 'just checking', startMs: 0, speechEndMs: 300 });
      await c.waitFor(() => c.of('final').length === 1, 'final');
      const rows = await db
        .select()
        .from(schema.utterances)
        .where(eq(schema.utterances.callId, sessionId));
      expect(rows.map((r) => r.text)).toEqual(['just checking']);
      const [call] = await db.select().from(schema.calls).where(eq(schema.calls.id, sessionId));
      expect(call).toMatchObject({ mode: 'live', recordingId: null });
      c.close();
    } finally {
      await server.app.close();
    }
  });
});
