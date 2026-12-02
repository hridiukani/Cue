import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createDb,
  type Db,
  findRecordingByExternalId,
  getRecordingUtterances,
  listRecordingRefs,
} from '@cue/db';
import { loadRootEnvFile } from '@cue/db/node';
import { GroqClient, isKnownPromptVersion, PROMPT_VERSION, SYSTEM_PROMPTS } from '@cue/suggest';
import {
  CALIBRATION_RULE,
  type CalibrationMetrics,
  calibrationMetrics,
  decide,
  mergePairResults,
  type PairResult,
  pairLines,
  type RepeatPair,
  repeatStats,
  spreadSample,
} from './calibration';
import { candidateToCaseSkeleton, findCandidates, type ScanRecording } from './candidates';
import { CATEGORIES, type EvalCase, parseCases, sha256 } from './cases';
import { checksProblems, formatChecks, runChecksOnly, summarizeChecks } from './checks-run';
import { compareRuns } from './compare';
import {
  JUDGE_PINNED,
  JUDGE_PROFILES,
  type JudgeProfile,
  judgeProfile,
  loadEvalConfig,
  useColor,
} from './config';
import { approxTokens, checkJudge, TRUNCATION_FACTOR } from './judge-check';
import { createJudgeClient } from './judge-endpoint';
import {
  GROQ_PROFILE_NAME,
  GroqJudgeClient,
  JUDGE_VERSION,
  type JudgeSettings,
  judgeSettingsKey,
  type ReasoningEffort,
} from './judge';
import { PRICING_SOURCE } from './pricing';
import {
  describeRateLimits,
  newRateLimitStats,
  type RateLimitStats,
  recordRateLimit,
} from './rate-limits';
import {
  isUnlicensedCase,
  REJUDGE_MAX_WAIT_S,
  type RejudgeOptions,
  type ResolveById,
  rejudgeRun,
  runJudge,
} from './rejudge';
import { COLOR, formatCompare, formatRun, PLAIN } from './report';
import { type LoadUtterances, parsePlaybooks, resolveCase, type ResolvedCase } from './resolve';
import { gitInfo, loadRun, resolveRunRef, type RunFile, saveRun } from './results';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_WAIT_MS,
  gradeLine,
  JudgeGate,
  runCases,
  type RunnerDeps,
} from './runner';
import { isUngraded, scoreRun } from './scoring';
import { buildTable, type Version } from './table';
import { runProblems, summarizeCase, summarizeRun } from './summary';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../..');
const CASES_FILE = path.join(PACKAGE_ROOT, 'dataset', 'cases.jsonl');
const PLAYBOOKS_FILE = path.join(PACKAGE_ROOT, 'dataset', 'playbooks.json');
const RESULTS_DIR = path.join(PACKAGE_ROOT, 'results');
const CANDIDATES_DIR = path.join(PACKAGE_ROOT, 'candidates');

const USAGE = `Usage:
  pnpm eval [run] [options]          run the eval and save the result
  pnpm eval checks [options]         generate lines, deterministic checks only (no judge; CI)
  pnpm eval rejudge <run>            grade a saved run's lines into a new file (nothing regenerated)
  pnpm eval judge-check [options]    test a judge endpoint: one verdict call + a truncation test
  pnpm eval calibrate <run>... [opts] regrade graded runs with another judge and measure agreement
  pnpm eval table <run> <run>...     compare graded runs in one Markdown table, with noise tests
  pnpm eval compare <A> <B>          diff two saved runs (B = after)
  pnpm eval candidates [options]     scan imported calls for candidate moments
  pnpm eval cases                    validate dataset/cases.jsonl and summarise it

run options:
  --model <id>            model under test (default: GROQ_MODEL or openai/gpt-oss-20b)
  --prompt-version <v>    system prompt version (default: ${PROMPT_VERSION}; known: ${Object.keys(SYSTEM_PROMPTS).join(', ')})
  --runs <n>              generations per case, to measure variance (default 3)
  --judge-model <id>      judge model, must differ from --model (default: EVAL_JUDGE_MODEL or openai/gpt-oss-120b)
  --smoke                 only the smoke subset (what CI runs)
  --case <id>             only this case (repeatable)
  --category <name>       only this category (repeatable): ${CATEGORIES.join(', ')}
  --concurrency <n>       generations in parallel (default 4)
  --judge-concurrency <n> judge calls in parallel (default 1; providers limit tokens per minute)
  The judge settings are pinned in src/config.ts (JUDGE_PINNED); these override them
  for an experiment, and the run is then not comparable with pinned ones:
  --judge-effort <e>      judge reasoning effort: low, medium, high (pinned ${JUDGE_PINNED.settings.reasoningEffort})
  --judge-max-tokens <n>  judge token budget, hidden reasoning included (pinned ${String(JUDGE_PINNED.settings.maxCompletionTokens)})
  --judge-interval <s>    at least this many seconds between judge calls (pinned ${String(JUDGE_PINNED.intervalS)})
  --max-wait <s>          longest provider retry-after to wait out (pinned ${String(JUDGE_PINNED.maxWaitS)}); a longer
                          one leaves the remaining lines ungraded, for pnpm eval rejudge
  --min-pass-rate <0-1>   exit 1 if the pass rate is below this
                          (it also exits 1 if more than 5% of runs are ungraded)
  --json <file>           also write the summary as JSON here
  --markdown <file>       append the report as Markdown (e.g. $GITHUB_STEP_SUMMARY)
  --no-db                 don't connect to the database (cases that need it are skipped)
  --model-interval <s>    at least this many seconds between the starts of generation calls
                          (default 0: none), to stay under the model's tokens-per-minute limit
  --max-retries <n>       rate-limit retries per request (default 8)
  --max-line-wait <s>     generation: give a line up as an error once it would wait longer than this
                          in total, rate limits and pacing included (default: no limit)
  --no-judge              generate and run the deterministic checks only: no judge call at all.
                          Every line is saved "not judged"; grade the file later with pnpm eval rejudge.

checks options (no judge, so no judge quota; nothing saved to results/):
  --model, --prompt-version, --runs, --smoke, --case, --category, --no-db   as for run
  --concurrency <n>       generations in parallel (default 2)
  --max-wait <s>          longest model retry-after to wait out (default 120)
  --min-pass-rate <0-1>   exit 1 if fewer lines than this pass every check
  --json <file>           write the summary and every line as JSON here
  --markdown <file>       append the report as Markdown

rejudge options (always writes a NEW results file; the original is never changed):
  <run> is "latest", "previous", a file path, or the start of a file name in results/
  Default: grade only the ungraded lines, with the run's own judge (one judge per file).
  --all                   regrade EVERY line, discarding earlier verdicts (always, for a --no-judge
                          file). Needs --judge-model and --judge-profile, named explicitly.
  --judge-model <id>      the judge model (for the separate endpoint: the JUDGE_MODEL it serves)
  --judge-profile <name>  ${Object.keys(JUDGE_PROFILES).join(' | ')} (src/config.ts JUDGE_PROFILES). A profile
                          other than groq never gets cases without a license (real-sales): they're left out.
  --accept-rubric <id>    grade this case against today's rubric although it changed since the run
                          (with --all, or for a case named with --case; repeatable; recorded)
  --case <id>             regrade every line of this case with the run's own judge, leaving every
                          other case exactly as it is (repeatable; not with --all)
  --max-retries <n>       rate-limit retries per line (default 8)
  --judge-effort, --judge-max-tokens, --judge-interval   groq profile only, as for run
  --max-wait <s>          default ${String(REJUDGE_MAX_WAIT_S)} for groq (rejudge can afford to wait longer)
  --judge-concurrency <n> default 1

table options (every run must be graded by the same judge model and endpoint):
  --label <name>          one per run, in order (default: each run's prompt version)
  --markdown <file>       also append the table here

calibrate options (new files only; the graded runs are never changed):
  <run>...                graded runs to calibrate against (their judge is the reference)
  --judge-model <id> --judge-profile <name>   the candidate judge, as for rejudge
  --repeat <n>            grade an evenly spread sample of n lines a second time (default 30)

judge-check options (sends licensed cases only; saves nothing):
  --judge-model <id> --judge-profile <name>   as for rejudge

compare options:
  A and B are "latest", "previous", a file path, or the start of a file name in results/
  --fail-on-regression    exit 1 if any case regressed

candidates options:
  --per-category <n>      candidates per category (default 10)`;

function positiveInt(v: string | undefined, flag: string, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

function connectDb(databaseUrl: string | undefined): { db: Db; close: () => Promise<void> } | null {
  if (!databaseUrl) return null;
  return createDb(databaseUrl);
}

function dbLoader(db: Db): LoadUtterances {
  return async (dataset, callId) => {
    const ref = await findRecordingByExternalId(db, dataset, callId);
    if (!ref) return null;
    const rows = await getRecordingUtterances(db, ref.id);
    return rows.map((r) => ({ idx: r.idx, speaker: r.speaker, text: r.text }));
  };
}

async function readCases(): Promise<{ cases: EvalCase[]; sha: string }> {
  const text = await readFile(CASES_FILE, 'utf8');
  return { cases: parseCases(text), sha: sha256(text) };
}

// ------------------------------------------------------------------ run

async function cmdRun(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      'prompt-version': { type: 'string' },
      runs: { type: 'string' },
      'judge-model': { type: 'string' },
      smoke: { type: 'boolean', default: false },
      case: { type: 'string', multiple: true },
      category: { type: 'string', multiple: true },
      concurrency: { type: 'string' },
      'judge-concurrency': { type: 'string' },
      ...JUDGE_FLAGS,
      'min-pass-rate': { type: 'string' },
      json: { type: 'string' },
      markdown: { type: 'string' },
      'no-db': { type: 'boolean', default: false },
      'no-judge': { type: 'boolean', default: false },
      'model-interval': { type: 'string' },
      'max-retries': { type: 'string' },
      'max-line-wait': { type: 'string' },
    },
    strict: true,
  });
  const noJudge = values['no-judge'];
  if (noJudge) {
    const judgeOnly = [
      'judge-model',
      'judge-concurrency',
      'judge-effort',
      'judge-max-tokens',
      'judge-interval',
      'min-pass-rate',
    ] as const;
    const given = judgeOnly.filter((k) => values[k] !== undefined);
    if (given.length > 0) {
      throw new Error(
        `--no-judge makes no judge calls, so ${given.map((k) => `--${k}`).join(', ')} can't apply. The judge is chosen later, in pnpm eval rejudge.`,
      );
    }
  }
  const judgeOpts = judgeFlags(values, {
    settings: JUDGE_PINNED.settings,
    intervalS: JUDGE_PINNED.intervalS,
    maxWaitS: JUDGE_PINNED.maxWaitS,
  });
  const config = loadEvalConfig();
  const model = values.model ?? config.defaultModel;
  const judgeModel = noJudge ? null : (values['judge-model'] ?? config.judgeModel);
  const promptVersion = values['prompt-version'] ?? PROMPT_VERSION;
  const runsPerCase = positiveInt(values.runs, '--runs', 3);
  const concurrency = positiveInt(values.concurrency, '--concurrency', 4);
  const modelIntervalS = nonNegativeSeconds(values['model-interval'], '--model-interval', 0);
  const maxRetries = positiveInt(values['max-retries'], '--max-retries', DEFAULT_MAX_RETRIES);
  const maxLineWaitS =
    values['max-line-wait'] === undefined
      ? null
      : nonNegativeSeconds(values['max-line-wait'], '--max-line-wait', 0);
  const judgeConcurrency = positiveInt(values['judge-concurrency'], '--judge-concurrency', 1);
  const minPassRate =
    values['min-pass-rate'] === undefined ? null : Number(values['min-pass-rate']);
  if (minPassRate !== null && !(minPassRate >= 0 && minPassRate <= 1)) {
    throw new Error('--min-pass-rate must be between 0 and 1');
  }
  if (!isKnownPromptVersion(promptVersion)) {
    throw new Error(
      `Unknown --prompt-version "${promptVersion}". Known: ${Object.keys(SYSTEM_PROMPTS).join(', ')}`,
    );
  }
  if (judgeModel === model) {
    throw new Error(
      `The judge must be a different model from the one under test (both are ${model}).`,
    );
  }
  if (!config.groqApiKey) throw new Error('GROQ_API_KEY is not set (.env, or the CI secret).');
  const categories = values.category ?? null;
  const { resolved, skipped, sha, close } = await loadSelectedCases(
    { smoke: values.smoke, caseIds: values.case ?? null, categories, noDb: values['no-db'] },
    config.databaseUrl,
  );
  try {
    console.log(
      `Running ${String(resolved.length)} case(s) × ${String(runsPerCase)} with ${model} (prompt ${promptVersion}), ${judgeModel === null ? 'NOT judged (--no-judge: generation and deterministic checks only)' : `judged by ${judgeModel}`}, concurrency ${String(concurrency)}${modelIntervalS > 0 ? `, one generation every ${String(modelIntervalS)} s` : ''}${skipped.length ? `; skipping ${String(skipped.length)}` : ''}`,
    );
    const total = resolved.length * runsPerCase;
    let done = 0;
    const rateLimits = newRateLimitStats();
    const records = await runCases(
      resolved,
      {
        model,
        promptVersion,
        runsPerCase,
        concurrency,
        judgeConcurrency,
        judgeMinIntervalMs: judgeOpts.intervalMs,
        modelMinIntervalMs: modelIntervalS * 1000,
        maxRetries,
        ...(maxLineWaitS === null ? {} : { maxLineWaitMs: maxLineWaitS * 1000 }),
        maxWaitMs: judgeOpts.maxWaitMs,
      },
      {
        llm: new GroqClient({ apiKey: config.groqApiKey, baseUrl: config.groqBaseUrl }),
        judge:
          judgeModel === null
            ? null
            : new GroqJudgeClient(judgeModel, {
                apiKey: config.groqApiKey,
                baseUrl: config.groqBaseUrl,
                settings: judgeOpts.settings,
              }),
        now: () => performance.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        timeout: (ms) => AbortSignal.timeout(ms),
        onRateLimited: rateLimitProgress(rateLimits),
        onRunDone: (_id, run) => {
          done++;
          // E = model error, U = ungraded (the judge failed), F = graded fail, g = generated (--no-judge).
          process.stdout.write(
            run.error
              ? 'E'
              : judgeModel === null
                ? 'g'
                : isUngraded(run)
                  ? 'U'
                  : run.pass
                    ? '.'
                    : 'F',
          );
          if (done % 60 === 0 || done === total)
            process.stdout.write(` ${String(done)}/${String(total)}\n`);
        },
      },
    );

    const run: RunFile = {
      schemaVersion: 1,
      meta: {
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
        git: await gitInfo(REPO_ROOT),
        model,
        judgeModel,
        judgeVersion: JUDGE_VERSION,
        promptVersion,
        runsPerCase,
        concurrency,
        ...(modelIntervalS > 0 ? { modelIntervalS } : {}),
        ...(maxRetries === DEFAULT_MAX_RETRIES ? {} : { maxRetries }),
        ...(maxLineWaitS === null ? {} : { maxLineWaitS }),
        casesFile: { path: path.relative(REPO_ROOT, CASES_FILE).replace(/\\/g, '/'), sha256: sha },
        selection: { smoke: values.smoke, caseIds: values.case ?? null, categories },
        skipped,
        pricing: { ...PRICING_SOURCE },
        ...(judgeModel === null ? {} : { judgeSettings: judgeOpts.settings }),
        rateLimits,
      },
      summary: summarizeRun(records, { model, judgeModel }),
      cases: records.map((r) => ({ ...r, summary: summarizeCase(r) })),
    };
    const file = await saveRun(RESULTS_DIR, run);
    console.log(`\n${formatRun(run, useColor(process.stdout.isTTY) ? COLOR : PLAIN)}`);
    printRateLimits(rateLimits);
    console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
    // pnpm runs this script inside packages/evals: resolve paths from where the command was typed.
    const out = (p: string | undefined) => (p ? path.resolve(config.invocationDir, p) : undefined);
    const jsonOut = out(values.json);
    const markdownOut = out(values.markdown);
    if (jsonOut) {
      await mkdir(path.dirname(jsonOut), { recursive: true });
      await writeFile(
        jsonOut,
        `${JSON.stringify({ meta: run.meta, summary: run.summary }, null, 2)}\n`,
      );
    }
    if (markdownOut) {
      await appendFile(
        markdownOut,
        `### Suggestion eval\n\n\`\`\`text\n${formatRun(run)}\n\`\`\`\n`,
      );
    }
    if (judgeModel === null) {
      // Nothing is graded yet, so the ungraded limit can't apply; generation errors still fail the run.
      const failed = records.flatMap((r) => r.runs).filter((r) => r.error !== null).length;
      return reportProblems(
        failed > 0
          ? [`${String(failed)} generation(s) failed: see the E marks and the errors above.`]
          : [],
      );
    }
    return reportProblems(
      runProblems(run.summary, { minPassRate, file: path.relative(process.cwd(), file) }),
    );
  } finally {
    await close();
  }
}

/** Pick the cases a run asked for and resolve their windows and playbooks. */
async function loadSelectedCases(
  sel: { smoke: boolean; caseIds: string[] | null; categories: string[] | null; noDb: boolean },
  databaseUrl: string | undefined,
): Promise<{
  resolved: ResolvedCase[];
  skipped: { caseId: string; reason: string }[];
  sha: string;
  close: () => Promise<void>;
}> {
  for (const c of sel.categories ?? []) {
    if (!(CATEGORIES as readonly string[]).includes(c))
      throw new Error(`Unknown --category "${c}"`);
  }
  const { cases: all, sha } = await readCases();
  const selected = all.filter(
    (c) =>
      (!sel.smoke || c.smoke) &&
      (!sel.caseIds || sel.caseIds.includes(c.id)) &&
      (!sel.categories || sel.categories.includes(c.category)),
  );
  const unknownIds = (sel.caseIds ?? []).filter((id) => !all.some((c) => c.id === id));
  if (unknownIds.length > 0) throw new Error(`Unknown --case: ${unknownIds.join(', ')}`);
  if (selected.length === 0) throw new Error('No cases selected.');

  const playbooks = parsePlaybooks(await readFile(PLAYBOOKS_FILE, 'utf8'));
  const needsDb = selected.some((c) => c.window === null);
  const conn = needsDb && !sel.noDb ? connectDb(databaseUrl) : null;
  const close = async () => {
    await conn?.close();
  };
  try {
    const resolved: ResolvedCase[] = [];
    const skipped: { caseId: string; reason: string }[] = [];
    for (const c of selected) {
      let r;
      try {
        r = await resolveCase(c, playbooks, conn ? dbLoader(conn.db) : null);
      } catch (err) {
        r = {
          ok: false as const,
          caseId: c.id,
          reason: `database: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (r.ok) resolved.push(r.resolved);
      else skipped.push({ caseId: r.caseId, reason: r.reason });
    }
    if (resolved.length === 0) {
      console.error(skipped.map((s) => `${s.caseId}: ${s.reason}`).join('\n'));
      throw new Error('Every selected case was skipped.');
    }
    return { resolved, skipped, sha, close };
  } catch (err) {
    await close();
    throw err;
  }
}

// ------------------------------------------------------------------ checks

async function cmdChecks(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      'prompt-version': { type: 'string' },
      runs: { type: 'string' },
      smoke: { type: 'boolean', default: false },
      case: { type: 'string', multiple: true },
      category: { type: 'string', multiple: true },
      concurrency: { type: 'string' },
      'max-wait': { type: 'string' },
      'min-pass-rate': { type: 'string' },
      json: { type: 'string' },
      markdown: { type: 'string' },
      'no-db': { type: 'boolean', default: false },
    },
    strict: true,
  });
  const config = loadEvalConfig();
  const model = values.model ?? config.defaultModel;
  const promptVersion = values['prompt-version'] ?? PROMPT_VERSION;
  const runsPerCase = positiveInt(values.runs, '--runs', 3);
  const concurrency = positiveInt(values.concurrency, '--concurrency', 2);
  const maxWaitMs =
    nonNegativeSeconds(values['max-wait'], '--max-wait', DEFAULT_MAX_WAIT_MS / 1000) * 1000;
  const minPassRate =
    values['min-pass-rate'] === undefined ? null : Number(values['min-pass-rate']);
  if (minPassRate !== null && !(minPassRate >= 0 && minPassRate <= 1)) {
    throw new Error('--min-pass-rate must be between 0 and 1');
  }
  if (!isKnownPromptVersion(promptVersion)) {
    throw new Error(
      `Unknown --prompt-version "${promptVersion}". Known: ${Object.keys(SYSTEM_PROMPTS).join(', ')}`,
    );
  }
  if (!config.groqApiKey) throw new Error('GROQ_API_KEY is not set (.env, or the CI secret).');
  const { resolved, skipped, close } = await loadSelectedCases(
    {
      smoke: values.smoke,
      caseIds: values.case ?? null,
      categories: values.category ?? null,
      noDb: values['no-db'],
    },
    config.databaseUrl,
  );
  try {
    console.log(
      `Checking ${String(resolved.length)} case(s) × ${String(runsPerCase)} with ${model} (prompt ${promptVersion}), deterministic checks only${skipped.length ? `; skipping ${String(skipped.length)}` : ''}`,
    );
    const rateLimits = newRateLimitStats();
    const lines = await runChecksOnly(
      resolved,
      { model, promptVersion, runsPerCase, concurrency, maxWaitMs },
      {
        llm: new GroqClient({ apiKey: config.groqApiKey, baseUrl: config.groqBaseUrl }),
        now: () => performance.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        timeout: (ms) => AbortSignal.timeout(ms),
        onRateLimited: rateLimitProgress(rateLimits),
        onLineDone: (l) => process.stdout.write(l.error ? 'E' : l.pass ? '.' : 'F'),
      },
    );
    const summary = summarizeChecks(lines);
    const report = formatChecks(summary, lines, { model, promptVersion });
    console.log(`\n\n${report}`);
    printRateLimits(rateLimits);
    for (const s of skipped) console.log(`Skipped ${s.caseId}: ${s.reason}`);
    const out = (p: string | undefined) => (p ? path.resolve(config.invocationDir, p) : undefined);
    const jsonOut = out(values.json);
    const markdownOut = out(values.markdown);
    if (jsonOut) {
      await mkdir(path.dirname(jsonOut), { recursive: true });
      const meta = {
        createdAt: new Date().toISOString(),
        git: await gitInfo(REPO_ROOT),
        model,
        promptVersion,
        runsPerCase,
        skipped,
      };
      await writeFile(jsonOut, `${JSON.stringify({ meta, summary, lines }, null, 2)}\n`);
    }
    if (markdownOut) {
      await appendFile(
        markdownOut,
        `### Suggestion checks (no judge)\n\n\`\`\`text\n${report}\n\`\`\`\n`,
      );
    }
    return reportProblems(checksProblems(summary, minPassRate));
  } finally {
    await close();
  }
}

function reportProblems(problems: readonly string[]): number {
  for (const p of problems) console.error(`\n${p}`);
  return problems.length > 0 ? 1 : 0;
}

// ------------------------------------------------------------------ judge flags

const JUDGE_FLAGS = {
  'judge-effort': { type: 'string' },
  'judge-max-tokens': { type: 'string' },
  'judge-interval': { type: 'string' },
  'max-wait': { type: 'string' },
} as const;

const EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

function nonNegativeSeconds(v: string | undefined, flag: string, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a number of seconds ≥ 0`);
  return n;
}

function judgeFlags(
  values: {
    'judge-effort'?: string;
    'judge-max-tokens'?: string;
    'judge-interval'?: string;
    'max-wait'?: string;
  },
  defaults: { settings: JudgeSettings; intervalS: number; maxWaitS: number; profileName?: string },
): { settings: JudgeSettings; intervalMs: number; maxWaitMs: number } {
  const profileName = defaults.profileName ?? GROQ_PROFILE_NAME;
  if (
    profileName !== GROQ_PROFILE_NAME &&
    (values['judge-effort'] !== undefined || values['judge-max-tokens'] !== undefined)
  ) {
    throw new Error(
      `Judge profile ${profileName} is defined once in src/config.ts (JUDGE_PROFILES), so every version is graded the same way: --judge-effort and --judge-max-tokens can't override it.`,
    );
  }
  const effort = values['judge-effort'] ?? defaults.settings.reasoningEffort;
  const reasoningEffort = effort === null ? null : EFFORTS.find((e) => e === effort);
  if (reasoningEffort === undefined)
    throw new Error(`--judge-effort must be one of ${EFFORTS.join(', ')}`);
  const settings: JudgeSettings = {
    ...defaults.settings,
    reasoningEffort,
    maxCompletionTokens: positiveInt(
      values['judge-max-tokens'],
      '--judge-max-tokens',
      defaults.settings.maxCompletionTokens,
    ),
  };
  if (judgeSettingsKey(settings) !== judgeSettingsKey(defaults.settings)) {
    console.warn(
      `Warning: judge settings ${judgeSettingsKey(settings)} differ from the pinned ${judgeSettingsKey(defaults.settings)} (src/config.ts): verdicts won't be comparable with pinned runs.`,
    );
  }
  return {
    settings,
    intervalMs:
      nonNegativeSeconds(values['judge-interval'], '--judge-interval', defaults.intervalS) * 1000,
    maxWaitMs: nonNegativeSeconds(values['max-wait'], '--max-wait', defaults.maxWaitS) * 1000,
  };
}

/** Progress marks: 'w' = waiting out a retry-after, '!' = gave up waiting (the rest go ungraded). */
function rateLimitProgress(stats: RateLimitStats): RunnerDeps['onRateLimited'] {
  let modelValuesLogged = false;
  return (who, ms, info, gaveUp, headerValues, message) => {
    recordRateLimit(stats, who, info, gaveUp);
    process.stdout.write(gaveUp ? '!' : 'w');
    // Once per run: the first model 429's header values (no names, no secrets), so the
    // log shows which limit it was. Order: RATE_LIMIT_HEADERS in @cue/suggest.
    if (who === 'model' && headerValues && !modelValuesLogged) {
      modelValuesLogged = true;
      process.stdout.write(
        `\n[first model 429] wait ${String(Math.round(ms / 1000))} s; values: ${headerValues.map((v) => v ?? '-').join(' | ')}${message ? `; message: ${message}` : ''}\n`,
      );
    }
  };
}

function printRateLimits(stats: RateLimitStats): void {
  const lines = describeRateLimits(stats);
  if (lines.length > 0) console.log(`\n${lines.join('\n')}`);
}

// ------------------------------------------------------------------ rejudge

/** "competitor 6, price_objection 7 · total 36": cases per category in a run. */
function casesPerCategory(cases: readonly { category: string }[]): string {
  const m = new Map<string, number>();
  for (const c of cases) m.set(c.category, (m.get(c.category) ?? 0) + 1);
  const parts = [...m.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k} ${String(n)}`);
  return `${parts.join(', ')} · total ${String(cases.length)}`;
}

async function resolverFor(
  source: RunFile,
  noDb: boolean,
  databaseUrl: string | undefined,
): Promise<{ resolveById: ResolveById; close: () => Promise<void> }> {
  const { cases } = await readCases();
  const byId = new Map(cases.map((c) => [c.id, c]));
  const playbooks = parsePlaybooks(await readFile(PLAYBOOKS_FILE, 'utf8'));
  const needsDb = source.cases.some((c) => byId.get(c.id)?.window === null);
  const conn = needsDb && !noDb ? connectDb(databaseUrl) : null;
  return {
    resolveById: async (caseId) => {
      const c = byId.get(caseId);
      if (!c) return { ok: false, reason: 'no longer in dataset/cases.jsonl' };
      try {
        const r = await resolveCase(c, playbooks, conn ? dbLoader(conn.db) : null);
        return r.ok ? { ok: true, resolved: r.resolved } : { ok: false, reason: r.reason };
      } catch (err) {
        return {
          ok: false,
          reason: `database: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    close: async () => {
      await conn?.close();
    },
  };
}

async function cmdRejudge(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...JUDGE_FLAGS,
      'judge-model': { type: 'string' },
      'judge-profile': { type: 'string' },
      all: { type: 'boolean', default: false },
      'accept-rubric': { type: 'string', multiple: true },
      case: { type: 'string', multiple: true },
      'max-retries': { type: 'string' },
      'judge-concurrency': { type: 'string' },
      'no-db': { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [ref] = positionals;
  if (!ref || positionals.length > 1) throw new Error('Usage: pnpm eval rejudge <results file>');
  const config = loadEvalConfig();

  // A bare name is looked up in results/; a path is resolved from where the command was typed.
  const sourceFile = await resolveRunRef(
    RESULTS_DIR,
    ref.endsWith('.json') ? path.resolve(config.invocationDir, ref) : ref,
  );
  const source = await loadRun(sourceFile);
  const previous = runJudge(source.meta);
  // A --no-judge file has nothing to keep: every line is graded by the judge given.
  const all = values.all || previous === null;
  const acceptRubric = new Set(values['accept-rubric'] ?? []);
  const regradeCases = new Set(values.case ?? []);
  if (regradeCases.size > 0 && all) {
    throw new Error(
      "--case regrades named cases with the run's own judge; it does not combine with --all.",
    );
  }
  const maxRetries = positiveInt(values['max-retries'], '--max-retries', DEFAULT_MAX_RETRIES);
  let judgeModel: string;
  let profile: JudgeProfile;
  if (all) {
    // Regrading every line replaces the judge: name it, never default it.
    if (!values['judge-model'] || !values['judge-profile']) {
      throw new Error(
        `Regrading every line needs the judge named explicitly: --judge-model <id> --judge-profile <${Object.keys(JUDGE_PROFILES).join('|')}>.`,
      );
    }
    judgeModel = values['judge-model'];
    profile = judgeProfile(values['judge-profile']);
  } else {
    judgeModel = values['judge-model'] ?? previous.model;
    profile = judgeProfile(values['judge-profile'] ?? previous.label);
  }
  if (judgeModel === source.meta.model) {
    throw new Error(
      `The judge must be a different model from the one under test (both are ${judgeModel}).`,
    );
  }
  const judgeOpts = judgeFlags(values, {
    settings: profile.settings,
    intervalS: profile.intervalS,
    maxWaitS: profile.endpoint === 'groq' ? REJUDGE_MAX_WAIT_S : profile.maxWaitS,
    profileName: profile.name,
  });
  const judgeConcurrency = positiveInt(values['judge-concurrency'], '--judge-concurrency', 1);
  const judge = createJudgeClient(profile, judgeModel, config);
  const excludeUnlicensed = all && !profile.allowsUnlicensedCases;
  const options: RejudgeOptions = {
    mode: all ? 'all' : 'ungraded',
    judgeLabel: profile.name,
    excludeUnlicensed,
    acceptRubricChange: acceptRubric,
    regradeCases,
  };

  const lines = source.cases.flatMap((c) => c.runs);
  const hasLine = (r: (typeof lines)[number]) => r.error === null && r.shown !== '';
  const pending = all
    ? lines.filter(hasLine).length
    : regradeCases.size > 0
      ? source.cases
          .filter((c) => regradeCases.has(c.id))
          .flatMap((c) => c.runs)
          .filter(hasLine).length
      : lines.filter((r) => isUngraded(r)).length;
  console.log(
    `${path.basename(sourceFile)}: model ${source.meta.model}, prompt ${source.meta.promptVersion}, ${String(source.summary.runs)} runs, judge ${previous ? `${previous.model} (${previous.label})` : 'none (--no-judge)'}.`,
  );
  if (!all && pending === 0) {
    console.log('Nothing to re-grade.');
    return 0;
  }
  // Only the model and the profile label: never the endpoint's address.
  console.log(
    `${all ? 'Regrading EVERY line' : regradeCases.size > 0 ? `Regrading the ${String(pending)} line(s) of ${[...regradeCases].join(', ')} (every other case unchanged)` : `Grading the ${String(pending)} ungraded line(s)`} with ${judgeModel} (profile ${profile.name}: ${judgeSettingsKey(judgeOpts.settings)}), ${judgeOpts.intervalMs > 0 ? `one call every ${String(judgeOpts.intervalMs / 1000)} s` : 'no spacing'}, waiting out retry-after up to ${String(judgeOpts.maxWaitMs / 1000)} s.`,
  );
  if (excludeUnlicensed) {
    const kept = source.cases.filter((c) => !isUnlicensedCase(c));
    const left = source.cases.length - kept.length;
    console.log(
      `Profile ${profile.name} isn't sent datasets without a license: leaving out ${String(left)} real-sales-derived case(s). Cases left: ${casesPerCategory(kept)}. Rates from this file are NOT comparable with figures over all ${String(source.cases.length)} cases.`,
    );
  }

  const resolver = await resolverFor(source, values['no-db'], config.databaseUrl);
  try {
    const rateLimits = newRateLimitStats();
    let done = 0;
    const now = () => performance.now();
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const total = excludeUnlicensed
      ? source.cases
          .filter((c) => !isUnlicensedCase(c))
          .flatMap((c) => c.runs)
          .filter((r) => r.error === null && r.shown !== '').length
      : pending;
    const { run, info } = await rejudgeRun(
      { file: sourceFile, run: source },
      resolver.resolveById,
      {
        judge,
        gate: new JudgeGate(judgeConcurrency, judgeOpts.intervalMs, { now, sleep }),
        maxWaitMs: judgeOpts.maxWaitMs,
        maxRetries,
        onRateLimited: rateLimitProgress(rateLimits),
        createdAt: () => new Date().toISOString(),
        git: await gitInfo(REPO_ROOT),
        onGraded: (_id, r) => {
          done++;
          process.stdout.write(isUngraded(r) ? 'U' : r.pass ? '.' : 'F');
          if (done % 60 === 0 || done === total)
            process.stdout.write(` ${String(done)}/${String(total)}\n`);
        },
      },
      options,
    );
    run.meta.rateLimits = rateLimits;
    const file = await saveRun(RESULTS_DIR, run);
    console.log(`\n${formatRun(run, useColor(process.stdout.isTTY) ? COLOR : PLAIN)}`);
    printRateLimits(rateLimits);
    for (const s of info.skipped) console.log(`Skipped ${s.caseId}: ${s.reason}`);
    for (const id of info.rubricAccepted ?? [])
      console.log(`Graded against today's rubric (--accept-rubric): ${id}`);
    if (info.excluded && info.excluded.length > 0) {
      console.log(
        `Left out ${String(info.excluded.length)} case(s) without a license; cases in this file: ${casesPerCategory(run.cases)}.`,
      );
    }
    console.log(
      `\nGraded ${String(info.regraded)} of ${String(total)}; ${String(info.stillUngraded)} still ungraded. Saved ${path.relative(process.cwd(), file)} (the original is unchanged).`,
    );
    return reportProblems(
      runProblems(run.summary, { minPassRate: null, file: path.relative(process.cwd(), file) }),
    );
  } finally {
    await resolver.close();
  }
}

// ------------------------------------------------------------------ calibrate

const pctOrDash = (x: number | null, digits = 1) =>
  x === null ? '–' : `${(x * 100).toFixed(digits)}%`;
const numOrDash = (x: number | null, digits = 2) => (x === null ? '–' : x.toFixed(digits));

function formatCalibration(title: string, m: CalibrationMetrics): string {
  const lines = [
    title,
    `  lines compared            ${String(m.pairs)} (sent ${String(m.sent)}, unparseable ${String(m.unparseable)} = ${pctOrDash(m.unparseableShare)})`,
    `  pass/fail agreement       ${pctOrDash(m.passAgreement)} (Cohen's kappa ${numOrDash(m.passKappa)}; candidate-only passes ${String(m.candidateOnlyPass)}, reference-only passes ${String(m.referenceOnlyPass)})`,
    `  mean |score difference|   ${numOrDash(m.meanAbsScoreDiff)} (same score on ${pctOrDash(m.exactScoreAgreement)} of lines)`,
    `  score correlation         ${numOrDash(m.scoreCorrelation)} (Pearson)`,
    `  mean score                reference ${numOrDash(m.meanScore.reference)} · candidate ${numOrDash(m.meanScore.candidate)}`,
    `  pass rate                 reference ${pctOrDash(m.passRate.reference)} · candidate ${pctOrDash(m.passRate.candidate)}`,
    `  must-not flags            item agreement ${pctOrDash(m.mustNot.itemAgreement)} of ${String(m.mustNot.items)} items; flagged by reference ${String(m.mustNot.flaggedByReference)}, by candidate ${String(m.mustNot.flaggedByCandidate)}, by both ${String(m.mustNot.flaggedByBoth)}; line-level agreement ${pctOrDash(m.mustNot.lineAgreement)}`,
    '  by category               pairs  pass agreement  mean |diff|',
  ];
  for (const [cat, c] of Object.entries(m.byCategory)) {
    lines.push(
      `    ${cat.padEnd(22)}  ${String(c.pairs).padStart(5)}  ${pctOrDash(c.passAgreement).padStart(14)}  ${numOrDash(c.meanAbsScoreDiff).padStart(11)}`,
    );
  }
  return lines.join('\n');
}

async function cmdCalibrate(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      'judge-model': { type: 'string' },
      'judge-profile': { type: 'string' },
      repeat: { type: 'string' },
      'no-db': { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length === 0 || !values['judge-model'] || !values['judge-profile']) {
    throw new Error(
      `Usage: pnpm eval calibrate <graded run> [<graded run> ...] --judge-model <id> --judge-profile <${Object.keys(JUDGE_PROFILES).join('|')}> [--repeat <n>]`,
    );
  }
  const config = loadEvalConfig();
  const profile = judgeProfile(values['judge-profile']);
  const judge = createJudgeClient(profile, values['judge-model'], config);
  const repeatN = values.repeat === undefined ? 30 : positiveInt(values.repeat, '--repeat', 30);
  const excludeUnlicensed = !profile.allowsUnlicensedCases;
  const now = () => performance.now();
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const gate = new JudgeGate(1, profile.intervalS * 1000, { now, sleep });
  const git = await gitInfo(REPO_ROOT);
  console.log(
    `Calibrating ${judge.model} (profile ${profile.name}: ${judgeSettingsKey(judge.settings)}) against the saved grades. Decision rule: pass/fail agreement >= ${String(CALIBRATION_RULE.minPassAgreement * 100)}%, mean |score difference| < ${String(CALIBRATION_RULE.maxMeanAbsScoreDiff)}, unparseable < ${String(CALIBRATION_RULE.maxUnparseableShare * 100)}%.`,
  );

  const perFile: {
    reference: string;
    referenceJudge: string;
    candidateFile: string;
    result: PairResult;
    run: RunFile;
    resolveById: ResolveById;
    close: () => Promise<void>;
  }[] = [];
  try {
    for (const ref of positionals) {
      const refFile = await resolveRunRef(
        RESULTS_DIR,
        ref.endsWith('.json') ? path.resolve(config.invocationDir, ref) : ref,
      );
      const source = await loadRun(refFile);
      const refJudge = runJudge(source.meta);
      if (!refJudge)
        throw new Error(`${path.basename(refFile)} has no grades to calibrate against.`);
      if (refJudge.model === judge.model) {
        throw new Error(`${path.basename(refFile)} was graded by ${judge.model} already.`);
      }
      if (judge.model === source.meta.model) {
        throw new Error(`The judge must differ from the model under test (${judge.model}).`);
      }
      const resolver = await resolverFor(
        source,
        values['no-db'] || excludeUnlicensed,
        config.databaseUrl,
      );
      const total = source.cases
        .filter((c) => !(excludeUnlicensed && isUnlicensedCase(c)))
        .flatMap((c) => c.runs)
        .filter((r) => r.error === null && r.shown !== '').length;
      console.log(
        `\n${path.basename(refFile)} (graded by ${refJudge.model}): regrading up to ${String(total)} lines${excludeUnlicensed ? `, real-sales cases left out (cases left: ${casesPerCategory(source.cases.filter((c) => !isUnlicensedCase(c)))})` : ''}.`,
      );
      let done = 0;
      const { run, info } = await rejudgeRun(
        { file: refFile, run: source },
        resolver.resolveById,
        {
          judge,
          gate,
          maxWaitMs: profile.maxWaitS * 1000,
          onRateLimited: rateLimitProgress(newRateLimitStats()),
          createdAt: () => new Date().toISOString(),
          git,
          onGraded: (_id, r) => {
            done++;
            process.stdout.write(isUngraded(r) ? 'U' : r.pass ? '.' : 'F');
            if (done % 60 === 0 || done === total)
              process.stdout.write(` ${String(done)}/${String(total)}\n`);
          },
        },
        {
          mode: 'all',
          judgeLabel: profile.name,
          excludeUnlicensed,
          acceptRubricChange: new Set(),
        },
      );
      const candidateFile = await saveRun(RESULTS_DIR, run);
      for (const s of info.skipped) {
        console.log(`\n  skipped ${s.caseId} (not compared): ${s.reason}`);
      }
      console.log(
        `\n  saved ${path.relative(process.cwd(), candidateFile)} (the reference is unchanged)`,
      );
      perFile.push({
        reference: path.basename(refFile),
        referenceJudge: refJudge.model,
        candidateFile: path.basename(candidateFile),
        result: pairLines(source, run),
        run,
        resolveById: resolver.resolveById,
        close: resolver.close,
      });
    }

    // Repeatability: grade an evenly spread sample a second time with the same judge.
    const pool = perFile.flatMap((f) => f.result.pairs.map((p) => ({ file: f, pair: p })));
    const sample = spreadSample(pool, repeatN);
    console.log(`\nRepeatability: grading ${String(sample.length)} lines a second time`);
    const repeats: RepeatPair[] = [];
    const repeatRows: { caseId: string; index: number; first: number; second: number | null }[] =
      [];
    for (const { file, pair } of sample) {
      const run = file.run.cases.find((c) => c.id === pair.caseId)?.runs[pair.index];
      const r = await file.resolveById(pair.caseId);
      if (!run || !r.ok) {
        repeats.push({ first: pair.candidate, second: null });
        repeatRows.push({
          caseId: pair.caseId,
          index: pair.index,
          first: pair.candidate.score,
          second: null,
        });
        process.stdout.write('U');
        continue;
      }
      const graded = await gradeLine(r.resolved, run.shown, {
        judge,
        gate,
        maxWaitMs: profile.maxWaitS * 1000,
      });
      const second = graded.verdict
        ? {
            score: graded.verdict.score,
            pass: scoreRun({
              checks: {
                shown: run.shown,
                words: run.words,
                checks: run.checks,
                pass: run.checks.every((x) => x.pass),
              },
              verdict: graded.verdict,
              error: null,
            }).pass,
          }
        : null;
      repeats.push({ first: pair.candidate, second });
      repeatRows.push({
        caseId: pair.caseId,
        index: pair.index,
        first: pair.candidate.score,
        second: second?.score ?? null,
      });
      process.stdout.write(
        second === null ? 'U' : second.score === pair.candidate.score ? '=' : '≠',
      );
    }
    process.stdout.write('\n');

    const pooled = calibrationMetrics(mergePairResults(perFile.map((f) => f.result)));
    const decision = decide(pooled);
    const repeat = repeatStats(repeats);
    console.log('');
    for (const f of perFile) {
      console.log(
        `${formatCalibration(`${f.reference} vs ${f.candidateFile}`, calibrationMetrics(f.result))}\n`,
      );
    }
    console.log(
      formatCalibration(
        `POOLED (reference ${perFile.map((f) => f.referenceJudge).join(', ')} · candidate ${judge.model})`,
        pooled,
      ),
    );
    console.log(
      `\nRepeatability: same score on ${String(repeat.sameScore)} of ${String(repeat.lines - repeat.failed)} lines, same pass/fail on ${String(repeat.samePass)}, mean |diff| ${numOrDash(repeat.meanAbsDiff)}${repeat.failed > 0 ? `, ${String(repeat.failed)} failed` : ''}.`,
    );
    const unparseable = perFile.flatMap((f) => f.result.unparseable);
    for (const u of unparseable)
      console.log(`  unparseable: ${u.caseId} #${String(u.index + 1)}: ${u.error}`);
    console.log('\nDecision rule (fixed before the run):');
    for (const c of decision.checks) {
      console.log(
        `  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name} ${c.name === 'mean absolute score difference' ? numOrDash(c.value) : pctOrDash(c.value)} (needs ${c.rule})`,
      );
    }
    console.log(
      `\n${judge.model} is ${decision.acceptable ? 'ACCEPTABLE' : 'NOT acceptable'} as the judge under this rule.`,
    );

    // A summary file next to the runs: model names, the profile label and the numbers only.
    await mkdir(RESULTS_DIR, { recursive: true });
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    const summaryFile = path.join(
      RESULTS_DIR,
      `calibration_${stamp}_${judge.model.replace(/[^a-zA-Z0-9.-]+/g, '-')}.json`,
    );
    await writeFile(
      summaryFile,
      `${JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          git,
          judge: { model: judge.model, label: profile.name, settings: judge.settings },
          rule: CALIBRATION_RULE,
          files: perFile.map((f) => ({
            reference: f.reference,
            referenceJudge: f.referenceJudge,
            candidate: f.candidateFile,
            metrics: calibrationMetrics(f.result),
            unparseable: f.result.unparseable,
          })),
          pooled,
          decision,
          repeat: { ...repeat, rows: repeatRows },
        },
        null,
        2,
      )}\n`,
      { encoding: 'utf8', flag: 'wx' },
    );
    console.log(`Saved ${path.relative(process.cwd(), summaryFile)}`);
    return 0;
  } finally {
    for (const f of perFile) await f.close();
  }
}

// ------------------------------------------------------------------ table

async function cmdTable(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      label: { type: 'string', multiple: true },
      markdown: { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length < 2) {
    throw new Error('Usage: pnpm eval table <run> <run> [...] [--label v1 --label v2 ...]');
  }
  const labels = values.label ?? [];
  if (labels.length > 0 && labels.length !== positionals.length) {
    throw new Error('Give one --label per run, in the same order, or none.');
  }
  const config = loadEvalConfig();
  const versions: Version[] = [];
  for (const [i, ref] of positionals.entries()) {
    const file = await resolveRunRef(
      RESULTS_DIR,
      ref.endsWith('.json') ? path.resolve(config.invocationDir, ref) : ref,
    );
    const run = await loadRun(file);
    versions.push({ label: labels[i] ?? run.meta.promptVersion, file, run });
  }
  const table = buildTable(versions);
  console.log(`Runs: ${versions.map((v) => `${v.label} = ${path.basename(v.file)}`).join('; ')}
`);
  console.log(table);
  if (values.markdown) {
    await appendFile(
      path.resolve(config.invocationDir, values.markdown),
      `${table}
`,
      'utf8',
    );
  }
  return 0;
}

// ------------------------------------------------------------------ judge-check

async function cmdJudgeCheck(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      'judge-model': { type: 'string' },
      'judge-profile': { type: 'string' },
    },
    strict: true,
  });
  if (!values['judge-model'] || !values['judge-profile']) {
    throw new Error(
      `Usage: pnpm eval judge-check --judge-model <id> --judge-profile <${Object.keys(JUDGE_PROFILES).join('|')}>`,
    );
  }
  const profile = judgeProfile(values['judge-profile']);
  const config = loadEvalConfig();
  const judge = createJudgeClient(profile, values['judge-model'], config);
  const { cases } = await readCases();
  const playbooks = parsePlaybooks(await readFile(PLAYBOOKS_FILE, 'utf8'));
  // Licensed content only: cases whose dataset has a license and whose window is in cases.jsonl.
  const licensed: ResolvedCase[] = [];
  for (const c of cases) {
    if (
      c.window === null ||
      isUnlicensedCase({ dataset: c.source.dataset, license: c.source.license })
    )
      continue;
    const r = await resolveCase(c, playbooks, null);
    if (r.ok) licensed.push(r.resolved);
  }
  const sample = licensed[0];
  if (!sample) throw new Error('No licensed case with an inline window in dataset/cases.jsonl.');
  const codeWord = `CUE-${randomUUID().slice(0, 8).toUpperCase()}`;
  console.log(
    `Checking judge ${judge.model} (profile ${profile.name}: ${judgeSettingsKey(judge.settings)}) with licensed content only (${String(licensed.length)} cases).`,
  );
  const result = await checkJudge(judge, {
    sample,
    line: 'I hear you on budget. What would it need to save your team each month to be worth it?',
    cases: licensed,
    codeWord,
  });
  const tok = (u: { promptTokens: number; completionTokens: number } | null) =>
    u
      ? `${String(u.promptTokens)} prompt + ${String(u.completionTokens)} completion tokens`
      : 'no usage reported';
  const v = result.verdict;
  console.log(
    `\n1. Verdict call (${v.caseId}): ${v.ok ? 'PASS' : 'FAIL'} in ${(v.ms / 1000).toFixed(1)} s, ${tok(v.usage)}\n   ${v.detail}`,
  );
  const t = result.truncation;
  console.log(
    `\n2. Truncation test: ${t.ok ? 'PASS' : 'FAIL'} in ${(t.ms / 1000).toFixed(1)} s, ${tok(t.usage)}\n   prompt ${String(t.promptChars)} chars (~${String(approxTokens(t.promptChars))} tokens), ${String(TRUNCATION_FACTOR)}× the longest judge prompt (${String(t.longestJudgePromptChars)} chars, ~${String(approxTokens(t.longestJudgePromptChars))} tokens)\n   ${t.detail}${t.answer !== null && !t.ok ? `\n   answer: ${t.answer}` : ''}`,
  );
  return v.ok && t.ok ? 0 : 1;
}

// ------------------------------------------------------------------ compare

async function cmdCompare(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { 'fail-on-regression': { type: 'boolean', default: false } },
    allowPositionals: true,
    strict: true,
  });
  const [refA = 'previous', refB = 'latest'] = positionals;
  const fileA = await resolveRunRef(RESULTS_DIR, refA);
  const fileB = await resolveRunRef(RESULTS_DIR, refB);
  const result = compareRuns(
    { file: fileA, run: await loadRun(fileA) },
    { file: fileB, run: await loadRun(fileB) },
  );
  console.log(formatCompare(result, useColor(process.stdout.isTTY) ? COLOR : PLAIN));
  return values['fail-on-regression'] && (result.regressions > 0 || result.overallRegressed)
    ? 1
    : 0;
}

// ------------------------------------------------------------------ candidates

async function cmdCandidates(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { 'per-category': { type: 'string' } },
    strict: true,
  });
  const perCategory = positiveInt(values['per-category'], '--per-category', 10);
  const conn = connectDb(loadEvalConfig().databaseUrl);
  if (!conn) throw new Error('DATABASE_URL is not set: candidates are found in imported calls.');
  try {
    const refs = await listRecordingRefs(conn.db);
    const recordings: ScanRecording[] = [];
    for (const r of refs) {
      const rows = await getRecordingUtterances(conn.db, r.id);
      recordings.push({
        datasetId: r.datasetId,
        externalId: r.externalId,
        title: r.title,
        license: r.license,
        utterances: rows.map((u) => ({ idx: u.idx, speaker: u.speaker, text: u.text })),
      });
    }
    const found = findCandidates(recordings, { perCategory });
    await mkdir(CANDIDATES_DIR, { recursive: true });
    const jsonl = found.map((c) => JSON.stringify(candidateToCaseSkeleton(c))).join('\n');
    await writeFile(path.join(CANDIDATES_DIR, 'candidates.jsonl'), `${jsonl}\n`);
    // A readable review sheet. This folder is gitignored: it holds windows from
    // datasets without a license (real-sales), which must stay local.
    const md = [
      `# Candidate moments (${String(found.length)}), ${new Date().toISOString().slice(0, 10)}`,
      '',
      'Local only (gitignored). Copy the good ones from candidates.jsonl into dataset/cases.jsonl and write their rubrics.',
      '',
      ...found.flatMap((c, i) => [
        `## ${String(i + 1)}. ${c.category}: "${c.matched}"`,
        '',
        `${c.dataset} (${c.license}) · ${c.callId} · utterances ${String(c.utterances[0])}-${String(c.utterances[1])}`,
        '',
        ...c.window.map((l) => `> ${l}`),
        '',
      ]),
    ].join('\n');
    await writeFile(path.join(CANDIDATES_DIR, 'candidates.md'), md);
    const byCat = new Map<string, number>();
    for (const c of found) byCat.set(c.category, (byCat.get(c.category) ?? 0) + 1);
    console.log(`Scanned ${String(recordings.length)} calls; ${String(found.length)} candidates:`);
    for (const cat of CATEGORIES) console.log(`  ${cat.padEnd(22)} ${String(byCat.get(cat) ?? 0)}`);
    console.log(`Wrote ${path.relative(process.cwd(), CANDIDATES_DIR)}/candidates.{jsonl,md}`);
    return 0;
  } finally {
    await conn.close();
  }
}

// ------------------------------------------------------------------ cases

async function cmdCases(): Promise<number> {
  const { cases } = await readCases();
  const count = (key: (c: EvalCase) => string) => {
    const m = new Map<string, number>();
    for (const c of cases) m.set(key(c), (m.get(key(c)) ?? 0) + 1);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  console.log(`${String(cases.length)} valid cases in ${path.relative(process.cwd(), CASES_FILE)}`);
  for (const [title, key] of [
    ['By category', (c: EvalCase) => c.category],
    ['By dataset (license)', (c: EvalCase) => `${c.source.dataset} (${c.source.license})`],
    ['By status', (c: EvalCase) => c.status],
  ] as const) {
    console.log(`\n${title}`);
    for (const [k, n] of count(key)) console.log(`  ${k.padEnd(52)} ${String(n)}`);
  }
  const smoke = cases.filter((c) => c.smoke).length;
  const fromDb = cases.filter((c) => c.window === null).length;
  console.log(
    `\nSmoke subset: ${String(smoke)} · windows loaded from the local DB: ${String(fromDb)}`,
  );
  return 0;
}

// ------------------------------------------------------------------ main

async function main(): Promise<number> {
  // pnpm forwards a literal "--" when called as `pnpm eval -- --model x`.
  const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'));
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  loadRootEnvFile();
  const [first, ...rest] = argv;
  switch (first) {
    case 'rejudge':
      return cmdRejudge(rest);
    case 'judge-check':
      return cmdJudgeCheck(rest);
    case 'calibrate':
      return cmdCalibrate(rest);
    case 'table':
      return cmdTable(rest);
    case 'checks':
      return cmdChecks(rest);
    case 'compare':
      return cmdCompare(rest);
    case 'candidates':
      return cmdCandidates(rest);
    case 'cases':
      return cmdCases();
    case 'run':
      return cmdRun(rest);
    default:
      return cmdRun(argv);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
