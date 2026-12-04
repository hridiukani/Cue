import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabasePoolMaxSchema } from '@cue/shared';
import { z } from 'zod';

const postgresUrl = z
  .url()
  .refine((u) => u.startsWith('postgres://') || u.startsWith('postgresql://'), {
    message: 'must be a postgres:// or postgresql:// URL',
  });

// An empty value (e.g. 'GROQ_API_KEY=' copied from .env.example) means "not set".
const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    REALTIME_HOST: z.string().min(1).default('localhost'),
    REALTIME_PORT: z.coerce.number().int().min(0).max(65_535).optional(),
    // Set by hosts like Render (the port they route traffic to). REALTIME_PORT wins if both are set.
    PORT: z.coerce.number().int().min(0).max(65_535).optional(),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: postgresUrl,
    DATABASE_POOL_MAX: DatabasePoolMaxSchema,
    // Shared with apps/web, which signs the WebSocket tickets.
    REALTIME_TICKET_SECRET: z
      .string()
      .min(32, 'REALTIME_TICKET_SECRET must be at least 32 characters'),
    // Browser origins allowed to open the WebSocket (comma-separated).
    REALTIME_ALLOWED_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((s) =>
        s
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.url()).min(1)),
    // Suggestions (optional: without a key they're disabled and the browser is told so).
    GROQ_API_KEY: optionalSecret,
    // gpt-oss-20b: llama-3.1-8b-instant returned model_not_found for our Groq account (2026-11-17).
    GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-20b'),
    GROQ_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
    SUGGESTION_FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(1500),
    SUGGESTION_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5000),

    // Speech-to-text spike (spikes/stt/README.md). Off by default; refused in production.
    // When on, recordings that have synthetic audio replay through SttSource; others are unchanged.
    CUE_STT_PROVIDER: z.enum(['off', 'deepgram', 'local']).default('off'),
    STT_AUDIO_VARIANT: z.enum(['clean', 'degraded']).default('clean'),
    DEEPGRAM_API_KEY: optionalSecret,
    STT_DEEPGRAM_MODEL: z.string().min(1).default('nova-3'),
    // Deepgram `endpointing`: ms of silence before it marks speech_final.
    STT_DEEPGRAM_ENDPOINTING_MS: z.coerce.number().int().min(10).max(5000).default(300),
    // sherpa-onnx rule2MinTrailingSilence: seconds of silence (after speech) before an endpoint.
    STT_LOCAL_RULE2_S: z.coerce.number().min(0.1).max(5).default(0.8),
    STT_BLOB_DIR: z
      .string()
      .min(1)
      .default(path.join(repoRoot, 'data', 'blobs')),
    STT_MODELS_DIR: z
      .string()
      .min(1)
      .default(path.join(repoRoot, 'data', 'models')),
    STT_RESULTS_DIR: z
      .string()
      .min(1)
      .default(path.join(repoRoot, 'data', 'stt-spike')),
    // Provider implementations live outside the pnpm workspace (native/vendor deps).
    STT_PROVIDER_MODULE: z
      .string()
      .min(1)
      .default(path.join(repoRoot, 'spikes', 'stt', 'src', 'providers', 'index.ts')),

    // Live microphone mode (docs/live-mic.md). Off by default; refused in production.
    // When on, the browser can stream the person's own mic to Deepgram (STT_DEEPGRAM_*).
    CUE_LIVE_MIC: z.enum(['off', 'on']).default('off'),
    // Timing results (speech_ended_at per line). Never audio, never transcript text.
    LIVE_RESULTS_DIR: z
      .string()
      .min(1)
      .default(path.join(repoRoot, 'data', 'live-mic')),
    // Suggestion requests per live session; protects the Groq daily token limit.
    LIVE_MAX_SUGGESTIONS: z.coerce.number().int().min(1).max(100).default(15),
  })
  .superRefine((e, ctx) => {
    if (e.NODE_ENV === 'production' && e.CUE_STT_PROVIDER !== 'off') {
      ctx.addIssue({
        code: 'custom',
        path: ['CUE_STT_PROVIDER'],
        message:
          'the speech-to-text spike is local-only: CUE_STT_PROVIDER must be off in production',
      });
    }
    if (e.NODE_ENV === 'production' && e.CUE_LIVE_MIC !== 'off') {
      ctx.addIssue({
        code: 'custom',
        path: ['CUE_LIVE_MIC'],
        message: 'live microphone mode is local-only: CUE_LIVE_MIC must be off in production',
      });
    }
    if (e.CUE_LIVE_MIC === 'on' && !e.DEEPGRAM_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEEPGRAM_API_KEY'],
        message: 'DEEPGRAM_API_KEY is required when CUE_LIVE_MIC=on',
      });
    }
    if (e.CUE_STT_PROVIDER === 'deepgram' && !e.DEEPGRAM_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEEPGRAM_API_KEY'],
        message: 'DEEPGRAM_API_KEY is required when CUE_STT_PROVIDER=deepgram',
      });
    }
  });

export type SttProviderName = 'deepgram' | 'local';

/** Speech-to-text spike settings; null when CUE_STT_PROVIDER=off (the default). */
export interface SttConfig {
  provider: SttProviderName;
  /** Only `local` keeps audio on this machine; anything else is treated as a cloud provider. */
  cloud: boolean;
  variant: 'clean' | 'degraded';
  deepgram: { apiKey: string | undefined; model: string; endpointingMs: number };
  local: { rule2MinTrailingSilenceS: number; modelsDir: string };
  blobDir: string;
  resultsDir: string;
  providerModule: string;
}

/** Live microphone settings; null when CUE_LIVE_MIC=off (the default). */
export interface LiveMicConfig {
  /** Always Deepgram (cloud), loaded from the spike's provider module. */
  stt: SttConfig & { provider: 'deepgram'; cloud: true };
  resultsDir: string;
  maxSuggestionsPerSession: number;
}

type Env = z.infer<typeof EnvSchema>;

export interface RealtimeConfig {
  nodeEnv: Env['NODE_ENV'];
  host: string;
  port: number;
  logLevel: Env['LOG_LEVEL'];
  databaseUrl: string;
  /** Undefined = the driver's default. */
  databasePoolMax: number | undefined;
  ticketSecret: string;
  allowedOrigins: string[];
  groq: { apiKey: string | undefined; model: string; baseUrl: string };
  suggestions: { firstTokenTimeoutMs: number; totalTimeoutMs: number };
  stt: SttConfig | null;
  liveMic: LiveMicConfig | null;
}

/** Load the repo-root .env into process.env if it exists. Real env vars win. */
export function loadEnvFileIfPresent(): void {
  try {
    process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
  } catch {
    // No .env file: use the real environment only.
  }
}

/** The only place apps/realtime reads env. Throws with a readable message if invalid. */
export function loadConfig(env: Record<string, string | undefined> = process.env): RealtimeConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid apps/realtime env:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  const sttCommon = {
    variant: e.STT_AUDIO_VARIANT,
    deepgram: {
      apiKey: e.DEEPGRAM_API_KEY,
      model: e.STT_DEEPGRAM_MODEL,
      endpointingMs: e.STT_DEEPGRAM_ENDPOINTING_MS,
    },
    local: {
      rule2MinTrailingSilenceS: e.STT_LOCAL_RULE2_S,
      modelsDir: path.resolve(e.STT_MODELS_DIR),
    },
    blobDir: path.resolve(e.STT_BLOB_DIR),
    resultsDir: path.resolve(e.STT_RESULTS_DIR),
    providerModule: path.resolve(e.STT_PROVIDER_MODULE),
  };
  return {
    nodeEnv: e.NODE_ENV,
    host: e.REALTIME_HOST,
    port: e.REALTIME_PORT ?? e.PORT ?? 4000,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    ticketSecret: e.REALTIME_TICKET_SECRET,
    allowedOrigins: e.REALTIME_ALLOWED_ORIGINS,
    groq: { apiKey: e.GROQ_API_KEY, model: e.GROQ_MODEL, baseUrl: e.GROQ_BASE_URL },
    suggestions: {
      firstTokenTimeoutMs: e.SUGGESTION_FIRST_TOKEN_TIMEOUT_MS,
      totalTimeoutMs: e.SUGGESTION_TOTAL_TIMEOUT_MS,
    },
    stt:
      e.CUE_STT_PROVIDER === 'off'
        ? null
        : { ...sttCommon, provider: e.CUE_STT_PROVIDER, cloud: e.CUE_STT_PROVIDER !== 'local' },
    liveMic:
      e.CUE_LIVE_MIC === 'off'
        ? null
        : {
            stt: { ...sttCommon, provider: 'deepgram', cloud: true },
            resultsDir: path.resolve(e.LIVE_RESULTS_DIR),
            maxSuggestionsPerSession: e.LIVE_MAX_SUGGESTIONS,
          },
  };
}
