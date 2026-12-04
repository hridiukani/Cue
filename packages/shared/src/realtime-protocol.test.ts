import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LIVE_AUDIO,
  MAX_CLIENT_MESSAGE_BYTES,
  parseClientMessage,
  parseServerMessage,
  PROTOCOL_VERSION,
} from './realtime-protocol';

const json = (v: unknown) => JSON.stringify(v);

describe('parseClientMessage', () => {
  it('accepts every client message type', () => {
    const msgs = [
      { type: 'hello', v: PROTOCOL_VERSION, ticket: 'v1.a.b' },
      { type: 'start', recordingId: randomUUID(), speed: '1x' },
      { type: 'start', recordingId: randomUUID(), speed: 'instant', positionMs: 5000 },
      { type: 'resume', sessionId: randomUUID() },
      { type: 'play' },
      { type: 'pause' },
      { type: 'seek', positionMs: 0 },
      { type: 'setSpeed', speed: '2x' },
      { type: 'ping' },
      { type: 'start', recordingId: randomUUID(), speed: '2x', playbookId: randomUUID() },
      { type: 'suggestionRendered', suggestionId: randomUUID(), renderDelayMs: 16 },
      { type: 'feedback', suggestionId: randomUUID(), signal: 'used' },
    ];
    for (const m of msgs) expect(parseClientMessage(json(m))).toEqual({ ok: true, message: m });
  });

  it.each([
    ['unknown type', { type: 'shutdown' }],
    ['extra field', { type: 'play', userId: 'x' }],
    ['wrong protocol version', { type: 'hello', v: 2, ticket: 't' }],
    ['bad speed', { type: 'setSpeed', speed: '10x' }],
    ['negative position', { type: 'seek', positionMs: -1 }],
    ['non-uuid id', { type: 'resume', sessionId: 'abc' }],
    [
      'negative render delay',
      { type: 'suggestionRendered', suggestionId: randomUUID(), renderDelayMs: -1 },
    ],
    [
      'absurd render delay',
      { type: 'suggestionRendered', suggestionId: randomUUID(), renderDelayMs: 600_000 },
    ],
    ['unknown feedback signal', { type: 'feedback', suggestionId: randomUUID(), signal: 'love' }],
    [
      'client-sent wall-clock time',
      { type: 'suggestionRendered', suggestionId: randomUUID(), renderDelayMs: 5, renderedAt: 1 },
    ],
  ])('rejects %s', (_label, msg) => {
    expect(parseClientMessage(json(msg)).ok).toBe(false);
  });

  it('rejects invalid JSON and oversized frames before parsing', () => {
    expect(parseClientMessage('{nope')).toEqual({ ok: false, error: 'not valid JSON' });
    const big = json({ type: 'hello', v: 1, ticket: 'x'.repeat(MAX_CLIENT_MESSAGE_BYTES) });
    expect(parseClientMessage(big)).toEqual({ ok: false, error: 'message too large' });
  });
});

describe('parseServerMessage', () => {
  const env = { seq: 3, serverTs: 1_790_000_000_000 };

  it('accepts a final and a session message', () => {
    const final = {
      type: 'final',
      utteranceId: randomUUID(),
      speaker: 'prospect',
      key: 'u-1',
      text: 'Hello?',
      startMs: 0,
      endMs: 900,
      ...env,
    };
    expect(parseServerMessage(json(final)).ok).toBe(true);
    const session = {
      type: 'session',
      sessionId: randomUUID(),
      recordingId: randomUUID(),
      title: 'Call',
      durationMs: 60000,
      timing: 'estimated',
      capabilities: { seek: true, speeds: ['1x', '2x', 'instant'] },
      suggestions: { available: true, model: 'llama-3.1-8b-instant', playbook: 'Outbound' },
      ...env,
    };
    expect(parseServerMessage(json(session)).ok).toBe(true);
  });

  it('accepts the suggestion lifecycle messages', () => {
    const s = randomUUID();
    for (const m of [
      { type: 'suggestionStarted', suggestionId: s, utteranceId: randomUUID() },
      { type: 'suggestionToken', suggestionId: s, text: 'Ask what' },
      {
        type: 'suggestionCompleted',
        suggestionId: s,
        text: 'Ask what it costs.',
        firstTokenMs: 310,
        lastTokenMs: 540,
      },
      { type: 'suggestionDropped', suggestionId: s, reason: 'first_token_timeout' },
      { type: 'feedbackSaved', suggestionId: s, signals: ['thumbs_up', 'used'] },
    ]) {
      expect(parseServerMessage(json({ ...m, ...env })).ok).toBe(true);
    }
  });

  it('requires the envelope on every server message', () => {
    expect(parseServerMessage(json({ type: 'pong' })).ok).toBe(false);
  });
});

describe('live microphone messages', () => {
  const env = { seq: 1, serverTs: 1_790_000_000_000 };

  it('accepts startLive and setSpeaker from the client', () => {
    for (const m of [
      { type: 'startLive' },
      { type: 'startLive', playbookId: randomUUID() },
      { type: 'setSpeaker', speaker: 'prospect' },
      { type: 'setSpeaker', speaker: 'rep' },
    ]) {
      expect(parseClientMessage(json(m))).toEqual({ ok: true, message: m });
    }
  });

  it.each([
    ['unknown speaker', { type: 'setSpeaker', speaker: 'coach' }],
    ['a recording on startLive', { type: 'startLive', recordingId: randomUUID() }],
    ['a client-chosen session id', { type: 'startLive', sessionId: randomUUID() }],
  ])('rejects %s', (_label, msg) => {
    expect(parseClientMessage(json(msg)).ok).toBe(false);
  });

  it('accepts liveSession and speaker from the server', () => {
    const live = {
      type: 'liveSession',
      sessionId: randomUUID(),
      title: 'Live mic',
      speaker: 'rep',
      sttProvider: 'deepgram nova-3 (cloud)',
      capabilities: { seek: false, speeds: ['1x'] },
      suggestions: { available: true, model: 'openai/gpt-oss-20b', playbook: null },
      ...env,
    };
    expect(parseServerMessage(json(live)).ok).toBe(true);
    expect(parseServerMessage(json({ type: 'speaker', speaker: 'prospect', ...env })).ok).toBe(
      true,
    );
    for (const code of ['audio_backlog', 'suggestion_cap']) {
      const status = {
        type: 'status',
        level: 'warning',
        code,
        message: 'x',
        retryable: false,
        ...env,
      };
      expect(parseServerMessage(json(status)).ok).toBe(true);
    }
  });

  it('describes 20 ms frames of 16 kHz PCM16 under the frame cap', () => {
    const frameBytes = (LIVE_AUDIO.sampleRate * LIVE_AUDIO.frameMs * 2) / 1000;
    expect(frameBytes).toBe(640);
    expect(frameBytes).toBeLessThan(LIVE_AUDIO.maxFrameBytes);
  });
});
