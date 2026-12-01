import type { JudgeVerdict } from './judge';
import type { RunFile } from './results';
import type { RunRecord } from './summary';

/**
 * `pnpm eval calibrate`: how closely a candidate judge agrees with the
 * reference judge on the same lines. Each candidate file is a regrade (mode
 * all) of a reference file, so lines pair up by case id and position.
 *
 * Only lines both judges graded are compared. A line the candidate failed to
 * grade counts as unparseable (it is a judge failure either way), and lines
 * the candidate wasn't sent (left-out or skipped cases) aren't counted at all.
 *
 * The decision rule is fixed before the run (CALIBRATION_RULE): the candidate
 * is acceptable only if all three thresholds hold.
 */
export const CALIBRATION_RULE = {
  minPassAgreement: 0.8,
  /** Strictly below. */
  maxMeanAbsScoreDiff: 0.7,
  /** Strictly below. */
  maxUnparseableShare: 0.03,
} as const;

export interface LinePair {
  caseId: string;
  category: string;
  index: number;
  reference: { pass: boolean; score: number; verdict: JudgeVerdict };
  candidate: { pass: boolean; score: number; verdict: JudgeVerdict };
}

export interface PairResult {
  pairs: LinePair[];
  /** Lines sent to the candidate judge (it had a line to grade and the reference graded it). */
  sent: number;
  /** Of those, lines where the candidate returned no usable verdict, with the reasons. */
  unparseable: { caseId: string; index: number; error: string }[];
}

const verdictOf = (r: RunRecord): JudgeVerdict | null => r.verdict;

export function pairLines(reference: RunFile, candidate: RunFile): PairResult {
  const ref = new Map(reference.cases.map((c) => [c.id, c]));
  const out: PairResult = { pairs: [], sent: 0, unparseable: [] };
  for (const c of candidate.cases) {
    const rc = ref.get(c.id);
    if (!rc) continue;
    c.runs.forEach((run, index) => {
      const rr = rc.runs[index];
      if (rr?.shown !== run.shown) return; // not the same line: never compare
      const rv = verdictOf(rr);
      if (!rv || run.error !== null || run.shown === '') return;
      // A case the candidate skipped (e.g. its rubric changed) was never sent.
      if (run.judgeError?.startsWith('not regraded:')) return;
      out.sent++;
      const cv = verdictOf(run);
      if (!cv) {
        out.unparseable.push({ caseId: c.id, index, error: run.judgeError ?? 'no verdict' });
        return;
      }
      out.pairs.push({
        caseId: c.id,
        category: c.category,
        index,
        reference: { pass: rr.pass, score: rv.score, verdict: rv },
        candidate: { pass: run.pass, score: cv.score, verdict: cv },
      });
    });
  }
  return out;
}

const mean = (xs: readonly number[]) =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pearson correlation; null when either side has no variance or there are < 2 pairs. */
export function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const mx = mean(xs);
  const my = mean(ys);
  if (mx === null || my === null || xs.length < 2) return null;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  xs.forEach((x, i) => {
    const y = ys[i] ?? 0;
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  });
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

/** Cohen's kappa for two binary raters: agreement beyond what chance alone gives. */
export function cohenKappa(a: readonly boolean[], b: readonly boolean[]): number | null {
  const n = a.length;
  if (n === 0) return null;
  const agree = a.filter((x, i) => x === b[i]).length / n;
  const pa = a.filter(Boolean).length / n;
  const pb = b.filter(Boolean).length / n;
  const chance = pa * pb + (1 - pa) * (1 - pb);
  return chance === 1 ? null : (agree - chance) / (1 - chance);
}

export interface CalibrationMetrics {
  pairs: number;
  sent: number;
  unparseable: number;
  unparseableShare: number | null;
  passAgreement: number | null;
  passKappa: number | null;
  /** Where they disagree: candidate passes a line the reference fails, and the reverse. */
  candidateOnlyPass: number;
  referenceOnlyPass: number;
  meanAbsScoreDiff: number | null;
  scoreCorrelation: number | null;
  exactScoreAgreement: number | null;
  meanScore: { reference: number | null; candidate: number | null };
  passRate: { reference: number | null; candidate: number | null };
  mustNot: {
    /** Item by item (every N id of every line). */
    items: number;
    itemAgreement: number | null;
    flaggedByReference: number;
    flaggedByCandidate: number;
    flaggedByBoth: number;
    /** Line level: "any must-not violated" agrees. */
    lineAgreement: number | null;
  };
  byCategory: Record<
    string,
    { pairs: number; passAgreement: number | null; meanAbsScoreDiff: number | null }
  >;
}

export function calibrationMetrics(result: PairResult): CalibrationMetrics {
  const p = result.pairs;
  const rs = p.map((x) => x.reference.score);
  const cs = p.map((x) => x.candidate.score);
  const share = (n: number, d: number) => (d === 0 ? null : n / d);
  let items = 0;
  let itemAgree = 0;
  let byRef = 0;
  let byCand = 0;
  let byBoth = 0;
  let lineAgree = 0;
  for (const x of p) {
    const a = x.reference.verdict.mustNotViolated;
    const b = x.candidate.verdict.mustNotViolated;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      items++;
      if (a[i] === b[i]) itemAgree++;
      if (a[i]) byRef++;
      if (b[i]) byCand++;
      if (a[i] && b[i]) byBoth++;
    }
    if (a.some(Boolean) === b.some(Boolean)) lineAgree++;
  }
  const categories = [...new Set(p.map((x) => x.category))].sort();
  const byCategory: CalibrationMetrics['byCategory'] = {};
  for (const cat of categories) {
    const q = p.filter((x) => x.category === cat);
    byCategory[cat] = {
      pairs: q.length,
      passAgreement: share(q.filter((x) => x.reference.pass === x.candidate.pass).length, q.length),
      meanAbsScoreDiff: mean(q.map((x) => Math.abs(x.reference.score - x.candidate.score))),
    };
  }
  return {
    pairs: p.length,
    sent: result.sent,
    unparseable: result.unparseable.length,
    unparseableShare: share(result.unparseable.length, result.sent),
    passAgreement: share(p.filter((x) => x.reference.pass === x.candidate.pass).length, p.length),
    passKappa: cohenKappa(
      p.map((x) => x.reference.pass),
      p.map((x) => x.candidate.pass),
    ),
    candidateOnlyPass: p.filter((x) => x.candidate.pass && !x.reference.pass).length,
    referenceOnlyPass: p.filter((x) => x.reference.pass && !x.candidate.pass).length,
    meanAbsScoreDiff: mean(p.map((x) => Math.abs(x.reference.score - x.candidate.score))),
    scoreCorrelation: pearson(rs, cs),
    exactScoreAgreement: share(
      p.filter((x) => x.reference.score === x.candidate.score).length,
      p.length,
    ),
    meanScore: { reference: mean(rs), candidate: mean(cs) },
    passRate: {
      reference: share(p.filter((x) => x.reference.pass).length, p.length),
      candidate: share(p.filter((x) => x.candidate.pass).length, p.length),
    },
    mustNot: {
      items,
      itemAgreement: share(itemAgree, items),
      flaggedByReference: byRef,
      flaggedByCandidate: byCand,
      flaggedByBoth: byBoth,
      lineAgreement: share(lineAgree, p.length),
    },
    byCategory,
  };
}

export function mergePairResults(results: readonly PairResult[]): PairResult {
  return {
    pairs: results.flatMap((r) => r.pairs),
    sent: results.reduce((n, r) => n + r.sent, 0),
    unparseable: results.flatMap((r) => r.unparseable),
  };
}

export interface CalibrationDecision {
  acceptable: boolean;
  checks: { name: string; value: number | null; pass: boolean; rule: string }[];
}

export function decide(m: CalibrationMetrics): CalibrationDecision {
  const r = CALIBRATION_RULE;
  const checks = [
    {
      name: 'pass/fail agreement',
      value: m.passAgreement,
      pass: m.passAgreement !== null && m.passAgreement >= r.minPassAgreement,
      rule: `>= ${String(r.minPassAgreement * 100)}%`,
    },
    {
      name: 'mean absolute score difference',
      value: m.meanAbsScoreDiff,
      pass: m.meanAbsScoreDiff !== null && m.meanAbsScoreDiff < r.maxMeanAbsScoreDiff,
      rule: `< ${String(r.maxMeanAbsScoreDiff)}`,
    },
    {
      name: 'unparseable verdicts',
      value: m.unparseableShare,
      pass: m.unparseableShare !== null && m.unparseableShare < r.maxUnparseableShare,
      rule: `< ${String(r.maxUnparseableShare * 100)}%`,
    },
  ];
  return { acceptable: checks.every((c) => c.pass), checks };
}

/** Evenly spread, deterministic sample of `n` items (all of them if there are fewer). */
export function spreadSample<T>(items: readonly T[], n: number): T[] {
  if (items.length <= n) return [...items];
  return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)] as T);
}

export interface RepeatResult {
  lines: number;
  sameScore: number;
  samePass: number;
  failed: number;
  meanAbsDiff: number | null;
}

export interface RepeatPair {
  first: { score: number; pass: boolean };
  second: { score: number; pass: boolean } | null;
}

export function repeatStats(repeats: readonly RepeatPair[]): RepeatResult {
  const ok = repeats.filter(
    (
      r,
    ): r is { first: { score: number; pass: boolean }; second: { score: number; pass: boolean } } =>
      r.second !== null,
  );
  return {
    lines: repeats.length,
    sameScore: ok.filter((r) => r.first.score === r.second.score).length,
    samePass: ok.filter((r) => r.first.pass === r.second.pass).length,
    failed: repeats.length - ok.length,
    meanAbsDiff: mean(ok.map((r) => Math.abs(r.first.score - r.second.score))),
  };
}
