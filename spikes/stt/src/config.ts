import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const EnvSchema = z.object({
  // Local docker compose database (docker-compose.yml defaults). The spike refuses any other host.
  DATABASE_URL: z.string().default('postgres://cue:cue@localhost:5434/cue'),
  BLOB_STORE_DIR: z.string().default(path.join(repoRoot, 'data', 'blobs')),
  STT_MODELS_DIR: z.string().default(path.join(repoRoot, 'data', 'models')),
  STT_RESULTS_DIR: z.string().default(path.join(repoRoot, 'data', 'stt-spike')),
  DEEPGRAM_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim())),
});

export interface SpikeConfig {
  repoRoot: string;
  databaseUrl: string;
  blobDir: string;
  modelsDir: string;
  resultsDir: string;
  deepgramApiKey: string | undefined;
}

/** Load the repo-root .env into process.env if it exists. Real env vars win. */
function loadEnvFileIfPresent(): void {
  try {
    process.loadEnvFile(path.join(repoRoot, '.env'));
  } catch {
    // No .env: use the real environment only.
  }
}

/** The only place the spike reads env. */
export function loadSpikeConfig(
  env: Record<string, string | undefined> = process.env,
): SpikeConfig {
  if (env === process.env) loadEnvFileIfPresent();
  const e = EnvSchema.parse(env);
  return {
    repoRoot,
    databaseUrl: e.DATABASE_URL,
    blobDir: path.resolve(e.BLOB_STORE_DIR),
    modelsDir: path.resolve(e.STT_MODELS_DIR),
    resultsDir: path.resolve(e.STT_RESULTS_DIR),
    deepgramApiKey: e.DEEPGRAM_API_KEY,
  };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
export function isLocalDatabase(url: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}
