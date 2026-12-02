import { formatGradedBy } from './compare';
import { runJudge } from './rejudge';
import type { RunFile } from './results';
import { isUngraded } from './scoring';

/**
 * `pnpm eval table <run>...`: one Markdown comparison of several graded runs
 * (e.g. suggest-v1, v2, v3), with the tests that say whether a difference is
 * more than noise at this sample size.
 *
 * - Fisher's exact test on line-level pass counts. Lines of one case aren't
 *   independent (N=3 per case), so these p-values are optimistic.
 * - A two-sided sign test on cases: each case shared by both runs either
 *   improved (higher pass rate), got worse, or tied. This is the honest test
 *   at this sample size; a difference is called clear only when it is below
 *   CLEAR_DIFFERENCE_P.
 *
 * All runs must be graded by the same judge model and endpoint: a table that
 * mixed judges would compare the judges, not the prompts.
 */
export const CLEAR_DIFFERENCE_P = 0.05;
export const NO_CLEAR_DIFFERENCE = 'no clear difference at this sample size';
export const OVER_WORDS = 20;

function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/** Two-sided Fisher's exact test for the 2x2 table [[a, b], [c, d]]. */
export function fisherExact(a: number, b: number, c: number, d: number): number {
  const r1 = a + b;
  const r2 = c + d;
  const c1 = a + c;
  const n = r1 + r2;
  const lf = (k: number) => logFactorial(k);
  const base = lf(r1) + lf(r2) + lf(c1) + lf(n - c1) - lf(n);
  const prob = (x: number) => Math.exp(base - lf(x) - lf(r1 - x) - lf(c1 - x) - lf(r2 - c1 + x));
  const observed = prob(a);
  let p = 0;
  for (let x = Math.max(0, c1 - r2); x <= Math.min(r1, c1); x++) {
    const px = prob(x);
    if (px <= observed * (1 + 1e-7)) p += px;
  }
  return Math.min(1, p);
}

/** Two-sided exact sign test: `up` improvements vs `down` declines (ties dropped). */
export function signTest(up: number, down: number): number {
  const n = up + down;
  if (n === 0) return 1;
  const k = Math.min(up, down);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logFactorial(n) - logFactorial(i) - logFactorial(n - i) - n * Math.log(2));
  }
  return Math.min(1, 2 * tail);
}

export interface Version {
  label: string;
  file: string;
  run: RunFile;
}

type Case = RunFile['cases'][number];

interface Counts {
  passes: number;
  graded: number;
}

function counts(cases: readonly Case[]): Counts {
  const lines = cases.flatMap((c) => c.runs).filter((r) => !isUngraded(r));
  return { passes: lines.filter((r) => r.pass).length, graded: lines.length };
}

const casePassRate = (c: Case): number | null => {
  const g = c.runs.filter((r) => !isUngraded(r));
  return g.length === 0 ? null : g.filter((r) => r.pass).length / g.length;
};

export interface PairTest {
  scope: string;
  a: Counts;
  b: Counts;
  fisherP: number;
  improved: number;
  worse: number;
  tied: number;
  signP: number;
  clear: boolean;
}

export function pairTest(scope: string, a: readonly Case[], b: readonly Case[]): PairTest {
  const ca = counts(a);
  const cb = counts(b);
  const byId = new Map(b.map((c) => [c.id, c]));
  let improved = 0;
  let worse = 0;
  let tied = 0;
  for (const x of a) {
    const y = byId.get(x.id);
    if (!y) continue;
    const pa = casePassRate(x);
    const pb = casePassRate(y);
    if (pa === null || pb === null) continue;
    if (pb > pa + 1e-9) improved++;
    else if (pb < pa - 1e-9) worse++;
    else tied++;
  }
  const signP = signTest(improved, worse);
  return {
    scope,
    a: ca,
    b: cb,
    fisherP: fisherExact(ca.passes, ca.graded - ca.passes, cb.passes, cb.graded - cb.passes),
    improved,
    worse,
    tied,
    signP,
    clear: signP < CLEAR_DIFFERENCE_P,
  };
}

const pct = (n: number, d: number) => (d === 0 ? '–' : `${((100 * n) / d).toFixed(1)}%`);
const fmt = (x: number | null | undefined, digits: number) =>
  x === null || x === undefined ? '–' : x.toFixed(digits);
const p3 = (p: number) => (p < 0.001 ? '<0.001' : p.toFixed(3));

/** Judges must match across versions; returns a description of the one judge. */
export function sameJudge(versions: readonly Version[]): string {
  const judges = versions.map((v) => {
    const j = runJudge(v.run.meta);
    return j ? `${j.model} (${j.label})` : 'none';
  });
  const distinct = [...new Set(judges)];
  if (distinct.length !== 1 || distinct[0] === 'none') {
    throw new Error(
      `Every run in one table must be graded by the same judge model and endpoint; got: ${versions.map((v, i) => `${v.label} = ${judges[i] ?? '?'}`).join(', ')}.`,
    );
  }
  return distinct[0] ?? '';
}

export function buildTable(
  versions: readonly Version[],
  opts: { tunedCategory?: string } = {},
): string {
  const judge = sameJudge(versions);
  const tuned = opts.tunedCategory ?? 'competitor';
  const out: string[] = [];
  const head = (cols: string[]) => {
    out.push(`| ${cols.join(' | ')} |`);
    out.push(`| ${cols.map(() => '---').join(' | ')} |`);
  };
  out.push(`Judge: ${judge}, for every version.`, '');
  head(['Metric', ...versions.map((v) => v.label)]);
  const row = (name: string, f: (v: Version) => string) =>
    out.push(`| ${name} | ${versions.map(f).join(' | ')} |`);
  row('Cases / lines', (v) => `${String(v.run.cases.length)} / ${String(v.run.summary.runs)}`);
  row('Pass rate (graded lines)', (v) => {
    const c = counts(v.run.cases);
    return `${pct(c.passes, c.graded)} (${String(c.passes)}/${String(c.graded)})`;
  });
  row('Mean score', (v) => fmt(v.run.summary.meanScore, 2));
  row(`Lines over ${String(OVER_WORDS)} words`, (v) => {
    const lines = v.run.cases.flatMap((c) => c.runs).filter((r) => r.error === null);
    return String(lines.filter((r) => r.words > OVER_WORDS).length);
  });
  row('First token p50 / p95', (v) => {
    const f = v.run.summary.firstTokenMs;
    return f ? `${String(Math.round(f.p50))} / ${String(Math.round(f.p95))} ms` : '–';
  });
  row('Cost per 1,000 (model under test)', (v) => `$${fmt(v.run.summary.costPer1000Usd, 4)}`);
  row('Ungraded lines', (v) => String(v.run.summary.ungraded));
  row('Model errors', (v) => String(v.run.summary.modelErrors));
  row('Judge settings (lines)', (v) => formatGradedBy(v.run.summary.gradedBy));
  out.push('');

  const categories = [...new Set(versions.flatMap((v) => v.run.cases.map((c) => c.category)))].sort(
    (x, y) => (x === tuned ? -1 : y === tuned ? 1 : x.localeCompare(y)),
  );
  const pairs: [Version, Version][] = [];
  for (let i = 0; i < versions.length; i++)
    for (let j = i + 1; j < versions.length; j++) {
      const a = versions[i];
      const b = versions[j];
      if (a && b) pairs.push([a, b]);
    }
  // Case-level counts next to every pass rate: improved / worse / tied (sign test p).
  head([
    'Category',
    'Role',
    ...versions.map((v) => v.label),
    ...pairs.map(([a, b]) => `${a.label} → ${b.label} cases ↑ / ↓ / = (p)`),
    'would_skip_in_production',
  ]);
  for (const cat of categories) {
    const inCat = (v: Version) => v.run.cases.filter((x) => x.category === cat);
    const cells = versions.map((v) => {
      const c = counts(inCat(v));
      return `${pct(c.passes, c.graded)} (${String(c.passes)}/${String(c.graded)})`;
    });
    const caseCells = pairs.map(([a, b]) => {
      const t = pairTest(cat, inCat(a), inCat(b));
      return `${String(t.improved)} / ${String(t.worse)} / ${String(t.tied)} (${p3(t.signP)})`;
    });
    // A property of the case, not the version: the first file that records it (older files don't).
    const skip = versions
      .map((v) => v.run.summary.byCategory[cat]?.wouldSkipInProduction)
      .find((x) => x !== null && x !== undefined);
    out.push(
      `| ${cat} | ${cat === tuned ? 'tuned on these cases' : 'regression check'} | ${cells.join(' | ')} | ${caseCells.join(' | ')} | ${skip === undefined ? '–' : String(skip)} |`,
    );
  }
  out.push('');

  head([
    'Comparison',
    'Scope',
    'Pass rates',
    'Cases improved / worse / tied',
    'Sign test p (cases)',
    'Fisher p (lines, optimistic)',
    'Reading',
  ]);
  for (const [a, b] of pairs) {
    const scopes: [string, (c: Case) => boolean][] = [
      ['all cases', () => true],
      [`${tuned} (tuned on these cases)`, (c) => c.category === tuned],
      ['the other six (regression check)', (c) => c.category !== tuned],
    ];
    for (const [scope, keep] of scopes) {
      const t = pairTest(scope, a.run.cases.filter(keep), b.run.cases.filter(keep));
      out.push(
        `| ${a.label} → ${b.label} | ${scope} | ${pct(t.a.passes, t.a.graded)} → ${pct(t.b.passes, t.b.graded)} | ${String(t.improved)} / ${String(t.worse)} / ${String(t.tied)} | ${p3(t.signP)} | ${p3(t.fisherP)} | ${t.clear ? `clear difference (p < ${String(CLEAR_DIFFERENCE_P)})` : NO_CLEAR_DIFFERENCE} |`,
      );
    }
  }
  return out.join('\n');
}
