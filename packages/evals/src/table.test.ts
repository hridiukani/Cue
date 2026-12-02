import { describe, expect, it } from 'vitest';
import { fakeCase, fakeRunFile } from './fixtures.test-helpers';
import {
  buildTable,
  fisherExact,
  NO_CLEAR_DIFFERENCE,
  pairTest,
  sameJudge,
  signTest,
  type Version,
} from './table';

describe('statistics', () => {
  it("matches Fisher's exact test reference values", () => {
    // scipy.stats.fisher_exact([[10, 8], [6, 12]]).pvalue = 0.314530
    expect(fisherExact(10, 8, 6, 12)).toBeCloseTo(0.31453, 5);
    // scipy.stats.fisher_exact([[1, 9], [11, 3]]).pvalue = 0.002759
    expect(fisherExact(1, 9, 11, 3)).toBeCloseTo(0.002759, 5);
    expect(fisherExact(5, 5, 5, 5)).toBeCloseTo(1, 6);
  });

  it('computes the two-sided sign test', () => {
    expect(signTest(0, 0)).toBe(1);
    expect(signTest(5, 0)).toBeCloseTo(0.0625); // 2 × 1/32
    expect(signTest(8, 2)).toBeCloseTo(0.109375); // 2 × 56/1024
    expect(signTest(3, 3)).toBe(1);
  });
});

describe('pairTest', () => {
  it('counts cases improved / worse / tied and calls a small change no clear difference', () => {
    const a = fakeRunFile([fakeCase('x', 1, 3), fakeCase('y', 3, 3), fakeCase('z', 2, 3)]).cases;
    const b = fakeRunFile([fakeCase('x', 3, 3), fakeCase('y', 2, 3), fakeCase('z', 2, 3)]).cases;
    const t = pairTest('all', a, b);
    expect(t).toMatchObject({ improved: 1, worse: 1, tied: 1, signP: 1, clear: false });
    expect(t.a).toEqual({ passes: 6, graded: 9 });
    expect(t.b).toEqual({ passes: 7, graded: 9 });
  });

  it('ignores ungraded lines in the pass counts', () => {
    const c = fakeCase('x', 3, 3);
    const ungraded = {
      ...c,
      runs: c.runs.map((r, i) => (i === 0 ? { ...r, verdict: null, pass: false, score: null } : r)),
    };
    const [a] = fakeRunFile([ungraded]).cases;
    const [b] = fakeRunFile([c]).cases;
    if (!a || !b) throw new Error('fixture');
    expect(pairTest('all', [a], [b]).a).toEqual({ passes: 2, graded: 2 });
  });
});

const version = (
  label: string,
  cases: ReturnType<typeof fakeCase>[],
  judgeModel = 'openai/gpt-oss-120b',
): Version => ({
  label,
  file: `${label}.json`,
  run: fakeRunFile(cases, { promptVersion: `suggest-${label}`, judgeModel }),
});

describe('buildTable', () => {
  it('refuses runs graded by different judges', () => {
    expect(() =>
      sameJudge([
        version('v1', [fakeCase('a', 3, 3)]),
        version('v2', [fakeCase('a', 3, 3)], 'gemma3:27b'),
      ]),
    ).toThrow(/same judge model and endpoint.*v2 = gemma3:27b \(groq\)/);
    expect(() =>
      sameJudge([
        version('v1', [fakeCase('a', 3, 3)]),
        version('v2', [fakeCase('a', 3, 3)], null as unknown as string),
      ]),
    ).toThrow(/same judge/);
  });

  it('marks the tuned category, labels the rest the regression check, and reads the tests', () => {
    const cases = (p: number) => [
      fakeCase('c1', p, 3, { category: 'competitor' }),
      fakeCase('p1', 2, 3, { category: 'price_objection' }),
    ];
    const t = buildTable([version('v1', cases(0)), version('v2', cases(3))]);
    expect(t).toContain('Judge: openai/gpt-oss-120b (groq), for every version.');
    expect(t).toMatch(
      /\| competitor \| tuned on these cases \| 0\.0% \(0\/3\) \| 100\.0% \(3\/3\) \|/,
    );
    expect(t).toMatch(/\| price_objection \| regression check \|/);
    // The competitor row is listed first, before the regression-check categories.
    expect(t.indexOf('| competitor |')).toBeLessThan(t.indexOf('| price_objection |'));
    expect(t).toContain(
      `| v1 → v2 | competitor (tuned on these cases) | 0.0% → 100.0% | 1 / 0 / 0 | 1.000 |`,
    );
    expect(t).toContain(NO_CLEAR_DIFFERENCE);
    expect(t).toMatch(/\| Pass rate \(graded lines\) \| 33\.3% \(2\/6\) \| 83\.3% \(5\/6\) \|/);
    expect(t).toMatch(/\| Lines over 20 words \| 0 \| 0 \|/);
    // Case-level counts next to every category's pass rates.
    expect(t).toContain('v1 → v2 cases ↑ / ↓ / = (p)');
    expect(t).toMatch(/\| competitor \| tuned on these cases \|[^\n]*\| 1 \/ 0 \/ 0 \(1\.000\) \|/);
    expect(t).toMatch(
      /\| price_objection \| regression check \|[^\n]*\| 0 \/ 0 \/ 1 \(1\.000\) \|/,
    );
  });
});
