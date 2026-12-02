import { describe, expect, it } from 'vitest';
import {
  EndpointMatcher,
  normalizeForWer,
  normalizeWords,
  normalizedWordErrors,
  numberToWords,
  percentile,
  scoreChannel,
  summarizeScores,
  wordErrors,
} from './endpointing';

const line = (speechStartMs: number, speechEndMs: number) => ({ speechStartMs, speechEndMs });

describe('EndpointMatcher', () => {
  const lines = [line(0, 1000), line(2000, 3000), line(4000, 5000)];

  it('matches one final per line and measures delay from the real speech end', () => {
    const m = new EndpointMatcher(lines);
    expect(m.onFinal(1400)).toEqual({
      kind: 'line',
      lineIndex: 0,
      speechEndMs: 1000,
      delayMs: 400,
      merged: 0,
    });
    expect(m.onFinal(3250)).toMatchObject({ kind: 'line', lineIndex: 1, delayMs: 250 });
    expect(m.unclosed).toBe(1);
  });

  it('counts a final that fires mid-line as an early split', () => {
    const m = new EndpointMatcher(lines);
    expect(m.onFinal(600)).toEqual({ kind: 'early' });
    expect(m.onFinal(1300)).toMatchObject({ kind: 'line', lineIndex: 0, delayMs: 300 });
  });

  it('measures a merged final against the last line it closed', () => {
    const m = new EndpointMatcher(lines);
    expect(m.onFinal(3500)).toMatchObject({ kind: 'line', lineIndex: 1, delayMs: 500, merged: 1 });
  });

  it('treats a final exactly at the speech end as closing it (delay 0)', () => {
    expect(new EndpointMatcher(lines).onFinal(1000)).toMatchObject({ lineIndex: 0, delayMs: 0 });
  });

  it('refuses lines out of order', () => {
    expect(() => new EndpointMatcher([line(0, 2000), line(500, 1000)])).toThrow(/order/);
  });
});

describe('scoreChannel and summarizeScores', () => {
  it('adds up delays, early splits, merges and missed lines across channels', () => {
    const a = scoreChannel(
      [line(0, 1000), line(2000, 3000), line(4000, 5000)],
      [
        { atMs: 500 }, // early
        { atMs: 1200 }, // line 0, 200
        { atMs: 5600 }, // lines 1+2 merged, 600 against line 2
      ],
    );
    expect(a).toEqual({ lines: 3, delays: [200, 600], earlySplits: 1, merged: 1, missed: 0 });
    const b = scoreChannel([line(0, 1000), line(2000, 3000)], [{ atMs: 1100 }]);
    expect(b.missed).toBe(1);
    const s = summarizeScores([a, b]);
    expect(s).toMatchObject({ lines: 5, earlySplits: 1, merged: 1, missed: 1, max: 600 });
    expect(s.delays).toEqual([100, 200, 600]);
    expect(s.p50).toBe(200);
  });
});

describe('percentile', () => {
  it('uses nearest rank and handles empty input', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('wordErrors', () => {
  it('ignores case and punctuation', () => {
    expect(normalizeWords("Hi Jake, I'm doing OKAY.")).toEqual([
      'hi',
      'jake',
      'im',
      'doing',
      'okay',
    ]);
    expect(wordErrors("Hi Jake, I'm fine.", 'HI JAKE IM FINE')).toEqual({ errors: 0, words: 4 });
  });

  it('counts substitutions, deletions and insertions', () => {
    expect(wordErrors('the pricing is high', 'deprising is very high')).toEqual({
      errors: 3, // the->deprising, pricing deleted, very inserted... minimal edit is 3
      words: 4,
    });
    expect(wordErrors('a b c', '')).toEqual({ errors: 3, words: 3 });
  });
});

describe('normalized WER', () => {
  it('spells numbers out', () => {
    expect(numberToWords(0)).toBe('zero');
    expect(numberToWords(24)).toBe('twenty four');
    expect(numberToWords(400_000)).toBe('four hundred thousand');
    expect(numberToWords(1_250_013)).toBe('one million two hundred fifty thousand thirteen');
  });

  it('expands money, percentages, ranges, 24/7, ordinals, decimals and times', () => {
    expect(normalizeForWer('My budget is around $400,000.')).toEqual(
      'my budget is around four hundred thousand dollars'.split(' '),
    );
    expect(normalizeForWer('a 15% off promotion')).toEqual(
      'a fifteen percent off promotion'.split(' '),
    );
    expect(normalizeForWer('takes 3-5 business days')).toEqual(
      'takes three to five business days'.split(' '),
    );
    expect(normalizeForWer('24/7 support')).toEqual('twenty four seven support'.split(' '));
    expect(normalizeForWer('the 1st and 22nd')).toEqual('the first and twenty second'.split(' '));
    expect(normalizeForWer('2.5 hours')).toEqual('two point five hours'.split(' '));
    expect(normalizeForWer('Thursday at 2 PM')).toEqual(normalizeForWer('THURSDAY AT TWO P M'));
    expect(normalizeForWer('at 2 p.m.')).toEqual(['at', 'two', 'pm']);
    expect(normalizeForWer('a 30-day window')).toEqual('a thirty day window'.split(' '));
  });

  it('treats okay, ok and o.k. as the same word', () => {
    expect(normalizeForWer('Okay, OK, o.k.')).toEqual(['okay', 'okay', 'okay']);
  });

  it('expands contractions (straight or curly apostrophes) and keeps possessives as one word', () => {
    expect(normalizeForWer("I'm sure you’ll see it's fine, we can't")).toEqual(
      'i am sure you will see it is fine we can not'.split(' '),
    );
    expect(normalizeForWer("don't, haven't, they're, we've, I'd")).toEqual(
      'do not have not they are we have i would'.split(' '),
    );
    expect(normalizeForWer("today's children's")).toEqual(['todays', 'childrens']);
  });

  it('removes errors that are only formatting, and keeps real ones', () => {
    const ref = "I'm looking at $400,000, okay?";
    const asr = 'I AM LOOKING AT FOUR HUNDRED THOUSAND DOLLARS OK';
    expect(wordErrors(ref, asr).errors).toBeGreaterThan(0);
    expect(normalizedWordErrors(ref, asr)).toEqual({ errors: 0, words: 9 });
    expect(normalizedWordErrors('the pricing is high', 'deprising is high').errors).toBe(2);
  });
});
