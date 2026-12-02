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
});

export interface SpikeConfig {
  repoRoot: string;
  databaseUrl: string;
  blobDir: string;
  modelsDir: string;
  resultsDir: string;
}

/** The only place the spike reads env. */
export function loadSpikeConfig(
  env: Record<string, string | undefined> = process.env,
): SpikeConfig {
  const e = EnvSchema.parse(env);
  return {
    repoRoot,
    databaseUrl: e.DATABASE_URL,
    blobDir: path.resolve(e.BLOB_STORE_DIR),
    modelsDir: path.resolve(e.STT_MODELS_DIR),
    resultsDir: path.resolve(e.STT_RESULTS_DIR),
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
