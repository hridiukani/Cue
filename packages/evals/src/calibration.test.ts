import { describe, expect, it } from 'vitest';
import {
  type CalibrationMetrics,
  calibrationMetrics,
  cohenKappa,
  decide,
  mergePairResults,
  pairLines,
  pearson,
  repeatStats,
  spreadSample,
} from './calibration';
import { fakeRun, fakeRunFile } from './fixtures.test-helpers';
import type { CaseRecord, RunRecord } from './summary';

const graded = (shown: string, score: number, violated = [false, false, false]): RunRecord =>
  fakeRun({
    shown,
    raw: shown,
    score,
    pass: score >= 4 && !violated.some(Boolean),
    verdict: { mustMet: [true], mustNotViolated: violated, score, rationale: 'r' },
  });

const kase = (id: string, category: string, runs: RunRecord[]): CaseRecord => ({
  id,
  category,
  dataset: 'gwenshap/sales-transcripts',
  license: 'apache-2.0',
  rubricHash: `h-${id}`,
  playbook: 'none',
  status: 'DRAFT',
  runs,
});

describe('pairLines', () => {
  it('pairs the same line by case and position, and counts unparseable verdicts', () => {
    const reference = fakeRunFile([
      kase('a', 'price_objection', [graded('one', 5), graded('two', 2), graded('three', 4)]),
      kase('b', 'competitor', [graded('four', 4)]),
    ]);
    const candidate = fakeRunFile([
      kase('a', 'price_objection', [
        graded('one', 4),
        fakeRun({
          shown: 'two',
          verdict: null,
          pass: false,
          score: null,
          judgeError: 'judge did not return JSON',
        }),
        graded('three', 3, [false, true, false]),
      ]),
      // A skipped case was never sent: not compared, not unparseable.
      kase('b', 'competitor', [
        fakeRun({
          shown: 'four',
          verdict: null,
          pass: false,
          score: null,
          judgeError: 'not regraded: rubric changed',
        }),
      ]),
    ]);
    const r = pairLines(reference, candidate);
    expect(r.sent).toBe(3);
    expect(r.unparseable).toEqual([{ caseId: 'a', index: 1, error: 'judge did not return JSON' }]);
    expect(r.pairs.map((p) => [p.caseId, p.index, p.reference.score, p.candidate.score])).toEqual([
      ['a', 0, 5, 4],
      ['a', 2, 4, 3],
    ]);
  });

  it('never pairs two different lines, and ignores cases the candidate left out', () => {
    const reference = fakeRunFile([
      kase('a', 'price_objection', [graded('one', 5)]),
      kase('gone', 'disengaged', [graded('x', 5)]),
    ]);
    const candidate = fakeRunFile([kase('a', 'price_objection', [graded('something else', 5)])]);
    expect(pairLines(reference, candidate)).toEqual({ pairs: [], sent: 0, unparseable: [] });
  });
});

describe('calibrationMetrics', () => {
  it('reports agreement, score difference, correlation, means, must-not flags and categories', () => {
    const reference = fakeRunFile([
      kase('a', 'price_objection', [graded('1', 5), graded('2', 4), graded('3', 2)]),
      kase('b', 'competitor', [graded('4', 3, [true, false, false])]),
    ]);
    const candidate = fakeRunFile([
      kase('a', 'price_objection', [graded('1', 5), graded('2', 5), graded('3', 4)]),
      kase('b', 'competitor', [graded('4', 2, [true, true, false])]),
    ]);
    const m = calibrationMetrics(pairLines(reference, candidate));
    expect(m.pairs).toBe(4);
    // Pass: ref T T F F, candidate T T T F → 3 of 4 agree; the candidate alone passes one.
    expect(m.passAgreement).toBe(0.75);
    expect(m.candidateOnlyPass).toBe(1);
    expect(m.referenceOnlyPass).toBe(0);
    expect(m.meanAbsScoreDiff).toBe((0 + 1 + 2 + 1) / 4);
    expect(m.exactScoreAgreement).toBe(0.25);
    expect(m.meanScore).toEqual({ reference: 3.5, candidate: 4 });
    expect(m.passRate).toEqual({ reference: 0.5, candidate: 0.75 });
    expect(m.scoreCorrelation).toBeCloseTo(pearson([5, 4, 2, 3], [5, 5, 4, 2]) ?? NaN);
    expect(m.mustNot).toEqual({
      items: 12,
      itemAgreement: 11 / 12,
      flaggedByReference: 1,
      flaggedByCandidate: 2,
      flaggedByBoth: 1,
      lineAgreement: 1,
    });
    expect(m.byCategory).toEqual({
      competitor: { pairs: 1, passAgreement: 1, meanAbsScoreDiff: 1 },
      price_objection: { pairs: 3, passAgreement: 2 / 3, meanAbsScoreDiff: 1 },
    });
    expect(m.unparseableShare).toBe(0);
  });

  it('pools several files', () => {
    const f = fakeRunFile([kase('a', 'price_objection', [graded('1', 5)])]);
    const r = pairLines(f, f);
    const pooled = mergePairResults([r, r]);
    expect(pooled.sent).toBe(2);
    expect(calibrationMetrics(pooled).passAgreement).toBe(1);
  });
});

describe('statistics', () => {
  it('computes Pearson correlation, null without variance', () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(pearson([4, 4, 4], [1, 2, 3])).toBeNull();
    expect(pearson([1], [1])).toBeNull();
  });

  it("computes Cohen's kappa", () => {
    expect(cohenKappa([true, false, true, false], [true, false, true, false])).toBe(1);
    expect(cohenKappa([true, true, false, false], [true, false, true, false])).toBe(0);
    expect(cohenKappa([], [])).toBeNull();
  });
});

describe('decide (rule fixed before the run)', () => {
  const metrics = (passAgreement: number, meanAbsScoreDiff: number, unparseableShare: number) =>
    ({ passAgreement, meanAbsScoreDiff, unparseableShare }) as CalibrationMetrics;

  it('accepts only when all three thresholds hold, at the exact edges', () => {
    expect(decide(metrics(0.8, 0.69, 0.029)).acceptable).toBe(true);
    expect(decide(metrics(0.799, 0.5, 0)).acceptable).toBe(false); // agreement >= 80%
    expect(decide(metrics(0.9, 0.7, 0)).acceptable).toBe(false); // difference strictly under 0.7
    expect(decide(metrics(0.9, 0.5, 0.03)).acceptable).toBe(false); // unparseable strictly under 3%
    expect(decide(metrics(0.9, 0.5, 0.03)).checks.map((c) => c.pass)).toEqual([true, true, false]);
  });
});

describe('repeatability', () => {
  it('spreads a deterministic sample across the list', () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    expect(spreadSample(items, 4)).toEqual([0, 25, 50, 75]);
    expect(spreadSample([1, 2], 30)).toEqual([1, 2]);
  });

  it('counts same scores and same pass/fail, and failed second calls', () => {
    expect(
      repeatStats([
        { first: { score: 4, pass: true }, second: { score: 4, pass: true } },
        { first: { score: 4, pass: true }, second: { score: 3, pass: false } },
        { first: { score: 2, pass: false }, second: null },
      ]),
    ).toEqual({ lines: 3, sameScore: 1, samePass: 1, failed: 1, meanAbsDiff: 0.5 });
  });
});
