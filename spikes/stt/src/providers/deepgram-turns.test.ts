import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DeepgramTurns, MessageSchema } from './deepgram-turns';

const results = (
  transcript: string,
  flags: { is_final?: boolean; speech_final?: boolean; from_finalize?: boolean },
  words: [number, number][] = [],
) =>
  MessageSchema.parse({
    type: 'Results',
    ...flags,
    channel: {
      alternatives: [{ transcript, words: words.map(([start, end]) => ({ start, end })) }],
    },
  });

describe('DeepgramTurns', () => {
  it('accumulates is_final segments and ends the turn on speech_final with word times', () => {
    const t = new DeepgramTurns();
    assert.deepEqual(t.onMessage(results('hello', {})), [{ kind: 'interim', text: 'hello' }]);
    assert.deepEqual(
      t.onMessage(
        results('hello there', { is_final: true }, [
          [0.5, 0.8],
          [0.9, 1.2],
        ]),
      ),
      [{ kind: 'interim', text: 'hello there' }],
    );
    assert.deepEqual(t.onMessage(results('how', {})), [
      { kind: 'interim', text: 'hello there how' },
    ]);
    assert.deepEqual(
      t.onMessage(
        results('how are you', { is_final: true, speech_final: true }, [
          [1.5, 1.7],
          [1.8, 2.0],
          [2.1, 2.345],
        ]),
      ),
      [
        {
          kind: 'final',
          text: 'hello there how are you',
          via: 'speech_final',
          startMs: 500,
          speechEndMs: 2345,
        },
      ],
    );
    // The next turn starts clean.
    assert.deepEqual(
      t.onMessage(results('next', { is_final: true, speech_final: true }, [[3, 3.2]])),
      [{ kind: 'final', text: 'next', via: 'speech_final', startMs: 3000, speechEndMs: 3200 }],
    );
  });

  it('ends on UtteranceEnd when speech_final never came, using last_word_end if needed', () => {
    const t = new DeepgramTurns();
    t.onMessage(results('wait', { is_final: true }));
    assert.deepEqual(
      t.onMessage(MessageSchema.parse({ type: 'UtteranceEnd', last_word_end: 1.25 })),
      [{ kind: 'final', text: 'wait', via: 'utterance_end', speechEndMs: 1250 }],
    );
    // Nothing pending: UtteranceEnd emits nothing.
    assert.deepEqual(t.onMessage(MessageSchema.parse({ type: 'UtteranceEnd' })), []);
  });

  it('ends the turn on the answer to a Finalize (speaker switch)', () => {
    const t = new DeepgramTurns();
    t.onMessage(results('I think', { is_final: true }, [[0.1, 0.4]]));
    assert.deepEqual(
      t.onMessage(results('so', { is_final: true, from_finalize: true }, [[0.5, 0.6]])),
      [{ kind: 'final', text: 'I think so', via: 'finalize', startMs: 100, speechEndMs: 600 }],
    );
  });

  it('flushes what is pending on close, and ignores other message types', () => {
    const t = new DeepgramTurns();
    assert.deepEqual(t.onMessage(MessageSchema.parse({ type: 'SpeechStarted', timestamp: 1 })), []);
    t.onMessage(results('almost', { is_final: true }));
    assert.deepEqual(t.end('flush'), [{ kind: 'final', text: 'almost', via: 'flush' }]);
    assert.deepEqual(t.end('flush'), []);
  });
});
