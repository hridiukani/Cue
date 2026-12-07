import { describe, expect, it } from 'vitest';
import {
  formatLiveSummary,
  type LiveRow,
  LiveRowSchema,
  type LiveSuggestion,
  stats,
  summarizeLive,
} from './live-summary';

const LABEL = "live microphone, the developer's own voice (not synthetic speech, not a real call)";
const row = (over: Partial<LiveRow> & Pick<LiveRow, 'utteranceId' | 'via'>): LiveRow => ({
  label: LABEL,
  sessionId: 'session-a',
  speaker: 'prospect',
  speechEndedAt: 1000,
  finalAt: 1600,
  firstWordToInterimMs: 800,
  switchToFinalMs: null,
  ...over,
});
const timed = (utteranceId: string, end: number): LiveSuggestion => ({
  utteranceId,
  status: 'completed',
  timings: {
    utterance_end: end,
    suggestion_request_sent: end + 10,
    first_token: end + 210,
    last_token: end + 610,
    rendered_in_client: end + 630,
  },
});

describe('stats', () => {
  it('uses nearest-rank percentiles and is null for no values', () => {
    expect(stats([])).toBeNull();
    expect(stats([5, 1, 3, 2, 4])).toEqual({ n: 5, min: 1, p50: 3, p90: 5, max: 5 });
  });
});

describe('summarizeLive', () => {
  it('keeps endpointing turns and key-press turns in separate buckets', () => {
    const rows = [
      row({ utteranceId: 'u1', via: 'speech_final', endedBy: 'endpointing' }),
      row({ utteranceId: 'u2', via: 'utterance_end' }),
      row({ utteranceId: 'u3', via: 'finalize', finalAt: 1050, switchToFinalMs: 54 }),
      row({ utteranceId: 'u4', via: 'flush', speechEndedAt: null }),
    ];
    const s = summarizeLive(rows, [timed('u1', 1600), timed('u3', 1050)]);
    expect([s.buckets.endpointing.turns, s.buckets.key_press.turns, s.buckets.other.turns]).toEqual(
      [2, 1, 1],
    );
    // Endpointing: speech ended at 1000, final at 1600, rendered 630 ms after the final.
    expect(s.buckets.endpointing.endToEndMs).toMatchObject({ n: 1, p50: 1230 });
    expect(s.buckets.endpointing.stages.endpointing).toMatchObject({ p50: 600 });
    expect(s.buckets.endpointing.suggestionsByStatus).toEqual({ completed: 1 });
    // Key press: the final came 50 ms after speech ended, so end to end is shorter.
    expect(s.buckets.key_press.endToEndMs).toMatchObject({ n: 1, p50: 680 });
    expect(s.buckets.key_press.switchToFinalMs).toMatchObject({ p50: 54 });
    expect(s.labels).toEqual([LABEL]);
  });

  it('counts suggestions that never fully rendered without timing them', () => {
    const s = summarizeLive(
      [row({ utteranceId: 'u1', via: 'speech_final' })],
      [{ utteranceId: 'u1', status: 'failed', timings: null }],
    );
    expect(s.buckets.endpointing.suggestionsByStatus).toEqual({ failed: 1 });
    expect(s.buckets.endpointing.endToEndMs).toBeNull();
  });

  it('reads smoke-test lines that predate endedBy and firstWordToInterimMs', () => {
    const old = LiveRowSchema.parse({
      label: LABEL,
      sessionId: 's',
      utteranceId: 'u',
      key: 'live-0-0',
      speaker: 'rep',
      via: 'finalize',
      speechEndedAt: 10,
      finalAt: 20,
      firstInterimAt: 1900,
      providerStartAt: 1000,
      onsetAt: 5,
      interimLagMs: 1895,
    });
    const s = summarizeLive([old], []);
    expect(s.buckets.key_press.firstWordToInterimMs).toMatchObject({ p50: 900 });
  });

  it('prints the label and both buckets, and no text', () => {
    const text = formatLiveSummary(
      summarizeLive(
        [
          row({ utteranceId: 'u1', via: 'speech_final' }),
          row({ utteranceId: 'u2', via: 'finalize' }),
        ],
        [],
      ),
    );
    expect(text).toContain(LABEL);
    expect(text).toContain('Turns ended by endpointing (silence): 1 turns');
    expect(text).toContain('Turns ended by a key press (speaker switch -> Finalize): 1 turns');
    expect(text).not.toContain('Other turns');
  });
});
