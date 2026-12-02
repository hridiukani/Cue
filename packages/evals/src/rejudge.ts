import { randomUUID } from 'node:crypto';
import { rubricHash } from './cases';
import type { DeterministicResult } from './checks';
import { GROQ_PROFILE_NAME, JUDGE_VERSION, type JudgeSettings, type RateLimitInfo } from './judge';
import type { ResolvedCase } from './resolve';
import { type RunFile, type RunMeta, withFreshSummaries } from './results';
import { type GradeContext, gradeLine } from './runner';
import { isUngraded, scoreRun } from './scoring';
import type { CaseRecord, RunRecord } from './summary';

/**
 * `pnpm eval rejudge <file>`: grade a saved eval run from the lines the model
 * already wrote. Nothing is regenerated, so the model's lines, latency and
 * cost stay exactly as measured; only the judge's verdicts change. The result
 * is always a NEW file: the original is never overwritten.
 *
 * Two modes, and neither ever mixes two judges in one file:
 *
 * - ungraded (default): fill in the ungraded lines with the run's OWN judge
 *   (same model and endpoint); the existing verdicts stay.
 * - all (--all, and always for a --no-judge file): regrade EVERY line with the
 *   judge given, discarding all earlier verdicts, so the whole file is graded
 *   by one judge with one profile. A line that can't be regraded is left
 *   ungraded, never with the old judge's verdict.
 *
 * A case whose rubric, playbook or window changed since the run is skipped:
 * grading it now would grade a line against a rubric the run didn't use.
 * In mode all, a case can be named in acceptRubricChange to grade it against
 * today's rubric instead (a documented rubric fix applied to every version).
 */

/**
 * Rejudge runs locally and can afford to wait: a retry-after of up to 15
 * minutes is waited out (`pnpm eval` stops at JUDGE_PINNED.maxWaitS); a longer
 * one means the daily quota is spent.
 */
export const REJUDGE_MAX_WAIT_S = 900;

export type RejudgeMode = 'ungraded' | 'all';

export interface RejudgeInfo {
  /** The file and run this one was re-graded from. */
  of: { file: string; runId: string };
  at: string;
  /** Missing in files written before --all existed (they were all 'ungraded'). */
  mode?: RejudgeMode;
  /** The judge that graded this file, and the label of its endpoint (never its address). */
  judge?: { model: string; label: string };
  /** The source file's judge (null: generated with --no-judge). */
  previousJudge?: { model: string; label: string } | null;
  judgeSettings: JudgeSettings;
  regraded: number;
  stillUngraded: number;
  skipped: { caseId: string; reason: string }[];
  /** Cases left out of this file entirely (datasets without a license, for a non-Groq judge). */
  excluded?: { caseId: string; category: string; reason: string }[];
  /** Cases graded against today's rubric although it changed since generation (acceptRubricChange). */
  rubricAccepted?: string[];
  /** --case: the only cases whose lines were regraded (every other case is as it was). */
  regradedCases?: string[];
  git: RunMeta['git'];
}

export type ResolveById = (
  caseId: string,
) => Promise<{ ok: true; resolved: ResolvedCase } | { ok: false; reason: string }>;

export interface RejudgeDeps extends GradeContext {
  createdAt: () => string;
  git: RunMeta['git'];
  onGraded?: (caseId: string, run: RunRecord) => void;
}

export interface RejudgeOptions {
  mode: RejudgeMode;
  /** What results files record instead of the judge endpoint's address, e.g. "self-hosted-ollama". */
  judgeLabel: string;
  /** Leave out cases from datasets without a license (any judge not on Groq). */
  excludeUnlicensed: boolean;
  /**
   * Case ids to grade against today's rubric although it changed since the
   * run. Mode all, or mode ungraded for cases listed in regradeCases.
   */
  acceptRubricChange: ReadonlySet<string>;
  /**
   * Mode ungraded only (--case): regrade EVERY line of these cases with the
   * run's own judge and leave every other case exactly as it is. Missing or
   * empty = fill in the ungraded lines of every case.
   */
  regradeCases?: ReadonlySet<string>;
}

export const DEFAULT_REJUDGE_OPTIONS: RejudgeOptions = {
  mode: 'ungraded',
  judgeLabel: GROQ_PROFILE_NAME,
  excludeUnlicensed: false,
  acceptRubricChange: new Set(),
};

/** Real-sales, or any dataset imported without a stated license. */
export function isUnlicensedCase(c: Pick<CaseRecord, 'dataset' | 'license'>): boolean {
  return c.license === 'unspecified' || c.dataset === 'liva-ai/real-sales';
}

/** The judge a saved run was graded by, with its endpoint label (older files: Groq). */
export function runJudge(meta: RunMeta): { model: string; label: string } | null {
  return meta.judgeModel === null
    ? null
    : { model: meta.judgeModel, label: meta.judgeEndpoint ?? GROQ_PROFILE_NAME };
}

const addUsage = (a: RunRecord['judgeUsage'], b: RunRecord['judgeUsage']) =>
  a && b
    ? {
        promptTokens: a.promptTokens + b.promptTokens,
        completionTokens: a.completionTokens + b.completionTokens,
        reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
      }
    : (a ?? b);

const checksOf = (run: RunRecord): DeterministicResult => ({
  shown: run.shown,
  words: run.words,
  checks: run.checks,
  pass: run.checks.every((x) => x.pass),
});

/** A run with every trace of a judge removed; ungraded (with `why`) if it had a line to grade. */
function withoutVerdict(run: RunRecord, why: string | null): RunRecord {
  const needsJudge = run.error === null && run.shown !== '';
  const judgeError = needsJudge ? why : null;
  const score = scoreRun({
    checks: run.error === null ? checksOf(run) : null,
    verdict: null,
    error: run.error,
    judgeError,
  });
  return {
    ...run,
    verdict: null,
    judgeError,
    pass: score.pass,
    score: score.score,
    reasons: score.reasons,
    judgeUsage: null,
    judgeSettings: null,
    judgeRateLimit: null,
    rejudged: needsJudge,
  };
}

export async function rejudgeRun(
  source: { file: string; run: RunFile },
  resolveById: ResolveById,
  deps: RejudgeDeps,
  opts: RejudgeOptions = DEFAULT_REJUDGE_OPTIONS,
): Promise<{ run: RunFile; info: RejudgeInfo; lastRateLimit: RateLimitInfo | null }> {
  const all = opts.mode === 'all';
  const regrade = opts.regradeCases ?? new Set<string>();
  /** Every line with text is graded: mode all, or a case named with --case. */
  const regradesAll = (id: string) => all || regrade.has(id);
  const previousJudge = runJudge(source.run.meta);
  if (!all) {
    // Filling in lines with another judge would leave two judges in one file.
    if (previousJudge === null) {
      throw new Error('this run has no judge yet (--no-judge): grade it in mode all');
    }
    if (previousJudge.model !== deps.judge.model || previousJudge.label !== opts.judgeLabel) {
      throw new Error(
        `this run was graded by ${previousJudge.model} (${previousJudge.label}); filling in its ungraded lines with ${deps.judge.model} (${opts.judgeLabel}) would mix two judges in one file. Regrade every line instead (--all).`,
      );
    }
    if (opts.excludeUnlicensed) throw new Error('excluding cases needs mode all');
    const notRegraded = [...opts.acceptRubricChange].filter((id) => !regrade.has(id));
    if (notRegraded.length > 0) {
      throw new Error(
        `accepting a rubric change without regrading every line of the case would mix two rubrics in it: ${notRegraded.join(', ')} (name it with --case, or use --all)`,
      );
    }
    const known = new Set(source.run.cases.map((c) => c.id));
    const unknown = [...regrade].filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`no such case in this run: ${unknown.join(', ')}`);
  } else if (regrade.size > 0) {
    throw new Error('--case applies to filling in a run with its own judge, not to --all');
  }
  const skipped: RejudgeInfo['skipped'] = [];
  const excluded: NonNullable<RejudgeInfo['excluded']> = [];
  const rubricAccepted: string[] = [];
  let regraded = 0;
  let lastRateLimit: RateLimitInfo | null = null;
  const cases: RunFile['cases'] = [];
  for (const c of source.run.cases) {
    if (all && opts.excludeUnlicensed && isUnlicensedCase(c)) {
      excluded.push({
        caseId: c.id,
        category: c.category,
        reason: `dataset ${c.dataset} has no stated license; it isn't sent to this judge`,
      });
      continue;
    }
    if (!all && regrade.size > 0 && !regrade.has(c.id)) {
      cases.push(c); // --case: every other case stays exactly as it was
      continue;
    }
    const pending = regradesAll(c.id) ? c.runs : c.runs.filter((r) => isUngraded(r));
    if (pending.length === 0) {
      cases.push(c);
      continue;
    }
    const r = await resolveById(c.id);
    let hash = c.rubricHash;
    let reason: string | null = r.ok ? null : r.reason;
    if (r.ok && rubricHash(r.resolved.case) !== c.rubricHash) {
      if (regradesAll(c.id) && opts.acceptRubricChange.has(c.id)) {
        hash = rubricHash(r.resolved.case);
        rubricAccepted.push(c.id);
      } else {
        reason =
          "its rubric, playbook or window changed since this run, so it can't be graded against the rubric the run used";
      }
    }
    if (reason !== null || !r.ok) {
      skipped.push({ caseId: c.id, reason: reason ?? 'unresolved' });
      cases.push(
        all
          ? {
              ...c,
              runs: c.runs.map((run) =>
                withoutVerdict(run, `not regraded: ${reason ?? 'unresolved'}`),
              ),
            }
          : c,
      );
      continue;
    }
    const runs: RunRecord[] = [];
    for (const run of c.runs) {
      const needsJudge = regradesAll(c.id)
        ? run.error === null && run.shown !== ''
        : isUngraded(run);
      if (!needsJudge) {
        runs.push(all ? withoutVerdict(run, null) : run);
        continue;
      }
      const graded = await gradeLine(r.resolved, run.shown, deps);
      if (graded.rateLimit) lastRateLimit = graded.rateLimit;
      const score = scoreRun({
        checks: checksOf(run),
        verdict: graded.verdict,
        error: null,
        judgeError: graded.error,
      });
      const next: RunRecord = {
        ...run,
        verdict: graded.verdict,
        judgeError: graded.error,
        pass: score.pass,
        score: score.score,
        reasons: score.reasons,
        // Mode all bills only this judge: the earlier judge's tokens belong to the earlier file.
        judgeUsage: all ? graded.usage : addUsage(run.judgeUsage, graded.usage),
        judgeSettings: graded.settings,
        judgeRateLimit: graded.error ? graded.rateLimit : null,
        rejudged: true,
      };
      if (graded.verdict) regraded++;
      runs.push(next);
      deps.onGraded?.(c.id, next);
    }
    cases.push({ ...c, rubricHash: hash, runs });
  }
  const stillUngraded = cases.flatMap((c) => c.runs).filter((r) => isUngraded(r)).length;
  const judge = { model: deps.judge.model, label: opts.judgeLabel };
  const info: RejudgeInfo = {
    of: { file: source.file, runId: source.run.meta.runId },
    at: deps.createdAt(),
    mode: opts.mode,
    judge,
    previousJudge,
    judgeSettings: deps.judge.settings,
    regraded,
    stillUngraded,
    skipped,
    ...(all ? { excluded } : {}),
    ...(rubricAccepted.length > 0 || all ? { rubricAccepted } : {}),
    ...(regrade.size > 0 ? { regradedCases: [...regrade] } : {}),
    git: deps.git,
  };
  const meta: RunMeta = {
    ...source.run.meta,
    // A new run id and time (so it sorts as the newest file); the generation's
    // git commit, model and prompt version stay as they were.
    runId: randomUUID(),
    createdAt: info.at,
    rejudge: info,
  };
  if (all) {
    meta.judgeModel = judge.model;
    meta.judgeEndpoint = judge.label;
    meta.judgeVersion = JUDGE_VERSION;
    meta.judgeSettings = deps.judge.settings;
    delete meta.rateLimits; // the source's limits were the generation's or another judge's
  }
  const run = withFreshSummaries({ ...source.run, meta, cases });
  return { run, info, lastRateLimit };
}
