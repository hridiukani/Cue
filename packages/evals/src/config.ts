import { z } from 'zod';
import { GROQ_PROFILE_NAME, type JudgeSettings } from './judge';

// An empty value (e.g. 'GROQ_API_KEY=' copied from .env.example) means "not set".
const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const EnvSchema = z.object({
  GROQ_API_KEY: optional,
  GROQ_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
  /** The model under test when --model isn't given: the same default as production. */
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-20b'),
  /** The judge. Must differ from the model under test. */
  EVAL_JUDGE_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
  /**
   * A separate, OpenAI-compatible judge endpoint (e.g. a self-hosted Ollama),
   * used by the judge profiles whose endpoint is "separate". Never written to
   * results files or logs: those record the model name and the profile label only.
   */
  JUDGE_BASE_URL: optional.pipe(z.url().optional()),
  /** Optional: a self-hosted server may not need a key. */
  JUDGE_API_KEY: optional,
  /** The model the separate endpoint serves; --judge-model must name it. */
  JUDGE_MODEL: optional,
  /** Only needed for cases whose window lives in the local database, and for `candidates`. */
  DATABASE_URL: optional,
  /** Set by pnpm to the folder the command was typed in (scripts run inside the package). */
  INIT_CWD: optional,
});

/**
 * The judge settings every graded run uses (`pnpm eval`, `pnpm eval rejudge`,
 * CI), pinned here so verdicts stay comparable across runs. Pinned 2026-11-20.
 * Results files record the settings per line, and compare flags a change or a mix.
 *
 * - low effort, 512 tokens: Groq admits a call against its tokens-per-day limit
 *   (200,000 for openai/gpt-oss-120b) by prompt + the FULL completion budget,
 *   so 512 instead of 1,024 fits more calls a day. A low-effort reply used at
 *   most 386 completion tokens in 164 graded lines (median call 1,205 tokens
 *   in total, 2026-11-19/20).
 * - one call every 12 s: 5 a minute × a median 1,205 tokens ≈ 6,000, under
 *   the 8,000 tokens-per-minute limit (an unusually long minute is waited out).
 * - wait out a retry-after of up to 120 s (a tokens-per-minute wait); a longer
 *   one means the daily quota is spent, so the rest are left ungraded at once.
 *
 * Caveat: runs before 2026-11-19 were graded at medium/1024
 * (LEGACY_JUDGE_SETTINGS). Low effort may grade more leniently, so compare
 * runs graded with the same settings.
 * Changing these is like changing the judge prompt: re-grade the baselines.
 */
export const JUDGE_PINNED: {
  readonly settings: JudgeSettings;
  readonly intervalS: number;
  readonly maxWaitS: number;
} = {
  settings: { reasoningEffort: 'low', maxCompletionTokens: 512 },
  intervalS: 12,
  maxWaitS: 120,
};

/**
 * How the judge is asked, one profile per endpoint, so every line a run's
 * judge grades is asked the same way. Selected with --judge-profile; the
 * settings (including the profile name) are recorded with every graded line,
 * and compare flags runs graded under different profiles.
 *
 * - groq: the pinned Groq settings (JUDGE_PINNED), unchanged.
 * - self-hosted-ollama: an OpenAI-compatible Ollama server at JUDGE_BASE_URL,
 *   written for gemma3:27b. No reasoning-effort parameter (not a reasoning
 *   model), temperature 0 with a fixed seed so a rerun gives the same verdicts,
 *   JSON-only replies (response_format json_object, as for Groq), max_tokens
 *   (the name Ollama documents) and no spacing: a self-hosted server has no
 *   per-minute quota. Datasets without a license (real-sales) are never sent
 *   to it: those cases are left out of the regraded file.
 */
export interface JudgeProfile {
  /** Also the label recorded in results files instead of the endpoint's address. */
  readonly name: string;
  /** groq: GROQ_BASE_URL + GROQ_API_KEY. separate: JUDGE_BASE_URL + JUDGE_API_KEY + JUDGE_MODEL. */
  readonly endpoint: 'groq' | 'separate';
  readonly settings: JudgeSettings;
  readonly intervalS: number;
  readonly maxWaitS: number;
  readonly timeoutMs: number;
  readonly tokenLimitParam: 'max_completion_tokens' | 'max_tokens';
  /** May cases from datasets without a license (real-sales) be sent to it? */
  readonly allowsUnlicensedCases: boolean;
}

export const SELF_HOSTED_OLLAMA_PROFILE_NAME = 'self-hosted-ollama';

export const JUDGE_PROFILES: Readonly<Record<string, JudgeProfile>> = {
  [GROQ_PROFILE_NAME]: {
    name: GROQ_PROFILE_NAME,
    endpoint: 'groq',
    settings: { ...JUDGE_PINNED.settings, profile: GROQ_PROFILE_NAME },
    intervalS: JUDGE_PINNED.intervalS,
    maxWaitS: JUDGE_PINNED.maxWaitS,
    timeoutMs: 60_000,
    tokenLimitParam: 'max_completion_tokens',
    allowsUnlicensedCases: true,
  },
  [SELF_HOSTED_OLLAMA_PROFILE_NAME]: {
    name: SELF_HOSTED_OLLAMA_PROFILE_NAME,
    endpoint: 'separate',
    settings: {
      reasoningEffort: null,
      maxCompletionTokens: 512,
      temperature: 0,
      seed: 7,
      profile: SELF_HOSTED_OLLAMA_PROFILE_NAME,
    },
    intervalS: 0,
    maxWaitS: 120,
    // A 27B model on a home server can take minutes to load on the first call.
    timeoutMs: 300_000,
    tokenLimitParam: 'max_tokens',
    allowsUnlicensedCases: false,
  },
};

export function judgeProfile(name: string): JudgeProfile {
  const p = JUDGE_PROFILES[name];
  if (!p) {
    throw new Error(
      `Unknown --judge-profile "${name}". Known: ${Object.keys(JUDGE_PROFILES).join(', ')}.`,
    );
  }
  return p;
}

export interface EvalConfig {
  groqApiKey: string | undefined;
  groqBaseUrl: string;
  defaultModel: string;
  judgeModel: string;
  /** The separate judge endpoint (JUDGE_BASE_URL), if configured. Never log or save baseUrl. */
  judgeEndpoint: { baseUrl: string; apiKey: string | undefined; model: string | undefined } | null;
  databaseUrl: string | undefined;
  /** Where relative output paths (--json, --markdown) resolve from: where `pnpm eval` was typed. */
  invocationDir: string;
}

/** The only place @cue/evals reads env. */
export function loadEvalConfig(env: Record<string, string | undefined> = process.env): EvalConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid @cue/evals env:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    groqApiKey: e.GROQ_API_KEY,
    groqBaseUrl: e.GROQ_BASE_URL,
    defaultModel: e.GROQ_MODEL,
    judgeModel: e.EVAL_JUDGE_MODEL,
    judgeEndpoint: e.JUDGE_BASE_URL
      ? { baseUrl: e.JUDGE_BASE_URL, apiKey: e.JUDGE_API_KEY, model: e.JUDGE_MODEL }
      : null,
    databaseUrl: e.DATABASE_URL,
    invocationDir: e.INIT_CWD ?? process.cwd(),
  };
}

/** Colour in the terminal only for a real TTY, and never when NO_COLOR is set. */
export function useColor(isTty: boolean, env: Record<string, string | undefined> = process.env) {
  return isTty && (env.NO_COLOR ?? '') === '';
}
