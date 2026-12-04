import { randomUUID } from 'node:crypto';
import { CLOSE_CODE, type ServerMessage } from '@cue/shared';
import { describe, expect, it } from 'vitest';
import {
  initialLiveState,
  type LiveAction,
  liveReducer,
  type LiveState,
  shouldReconnectLive,
} from './live-state';

const env = { seq: 0, serverTs: 1 };
type Body = ServerMessage extends infer M
  ? M extends unknown
    ? Omit<M, 'seq' | 'serverTs'>
    : never
  : never;
const server = (message: Body): LiveAction =>
  ({ type: 'server', message: { ...message, ...env } });
const run = (actions: LiveAction[], from: LiveState = initialLiveState()) =>
  actions.reduce(liveReducer, from);

const SESSION = randomUUID();
const liveSession = (id = SESSION) =>
  server({
    type: 'liveSession',
    sessionId: id,
    title: 'Live microphone',
    speaker: 'rep',
    sttProvider: 'deepgram nova-3 (cloud)',
    capabilities: { seek: false, speeds: ['1x'] },
    suggestions: { available: false, model: null, playbook: null },
  });

describe('liveReducer', () => {
  it('starts with the mic off, speaking as the rep', () => {
    expect(initialLiveState()).toMatchObject({ mic: 'off', speaker: 'rep', playback: 'idle' });
  });

  it('adopts a live session and shows where the audio goes', () => {
    const s = run([server({ type: 'ready', v: 1 }), liveSession()]);
    expect(s).toMatchObject({
      connection: 'open',
      sessionId: SESSION,
      sttProvider: 'deepgram nova-3 (cloud)',
      suggestions: { available: false },
    });
  });

  it('follows the role the server confirms', () => {
    const s = run([liveSession(), server({ type: 'speaker', speaker: 'prospect' })]);
    expect(s.speaker).toBe('prospect');
  });

  it('shows interims and replaces them with finals, like replay', () => {
    const s1 = run([
      liveSession(),
      server({
        type: 'interim',
        speaker: 'prospect',
        key: 'live-0-0',
        text: 'how',
        startMs: 0,
        endMs: 200,
      }),
    ]);
    expect(s1.interims['live-0-0']?.text).toBe('how');
    const s2 = run(
      [
        server({
          type: 'final',
          utteranceId: randomUUID(),
          speaker: 'prospect',
          key: 'live-0-0',
          text: 'how much is it',
          startMs: 0,
          endMs: 900,
        }),
      ],
      s1,
    );
    expect(s2.interims).toEqual({});
    expect(s2.finals.map((f) => f.text)).toEqual(['how much is it']);
  });

  it('keeps the transcript on a resume of the same session, and resets on a new one', () => {
    const withLine = run([
      liveSession(),
      server({
        type: 'final',
        utteranceId: randomUUID(),
        speaker: 'rep',
        key: 'k',
        text: 'hi',
        startMs: 0,
        endMs: 100,
      }),
    ]);
    expect(run([liveSession()], withLine).finals).toHaveLength(1);
    expect(run([liveSession(randomUUID())], withLine).finals).toHaveLength(0);
  });

  it('offers Retry when speech-to-text failed', () => {
    const s = run([
      liveSession(),
      server({
        type: 'status',
        level: 'error',
        code: 'source_error',
        message: 'Lost the speech-to-text connection.',
        retryable: true,
      }),
    ]);
    expect(s.banner).toEqual({
      level: 'error',
      message: 'Lost the speech-to-text connection.',
      action: 'retry',
    });
  });

  it('shows the suggestion limit and backlog as warnings', () => {
    const s = run([
      server({
        type: 'status',
        level: 'warning',
        code: 'suggestion_cap',
        message: 'Suggestion limit reached.',
        retryable: false,
      }),
    ]);
    expect(s.banner).toEqual({ level: 'warning', message: 'Suggestion limit reached.' });
  });

  it('tracks the microphone and resets the meter when it stops', () => {
    const on = run([
      { type: 'mic', status: 'on', settings: '16000 Hz' },
      { type: 'level', db: -30 },
    ]);
    expect(on).toMatchObject({ mic: 'on', levelDb: -30, micSettings: '16000 Hz' });
    expect(run([{ type: 'mic', status: 'off' }], on)).toMatchObject({ mic: 'off', levelDb: -100 });
    expect(run([{ type: 'mic', status: 'denied', error: 'Permission denied' }])).toMatchObject({
      mic: 'denied',
      micError: 'Permission denied',
    });
  });

  it('says the audio was refused, and does not retry, on 4430 and 4413', () => {
    for (const code of [CLOSE_CODE.audioTooFast, CLOSE_CODE.messageTooLarge]) {
      expect(shouldReconnectLive(code)).toBe(false);
      const s = run([{ type: 'socket_closed', code, attempt: 0, willRetry: false }]);
      expect(s.banner?.level).toBe('error');
      expect(s.banner?.message).toMatch(/refused/);
    }
    expect(shouldReconnectLive(1006)).toBe(true);
    expect(shouldReconnectLive(CLOSE_CODE.notFound)).toBe(false);
  });

  it('calls an ended session a live session, not a replay', () => {
    const s = run([
      { type: 'socket_closed', code: CLOSE_CODE.notFound, attempt: 0, willRetry: false },
    ]);
    expect(s.banner).toMatchObject({ message: 'This live session has ended.', action: 'restart' });
  });
});
