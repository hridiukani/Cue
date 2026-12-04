import { DatabasePoolMaxSchema } from '@cue/shared';
import { z } from 'zod';
import { AllowedGithubLoginsSchema } from '@/lib/access';

const PublicEnvSchema = z.object({
  NEXT_PUBLIC_REALTIME_URL: z
    .url()
    .refine((u) => u.startsWith('ws://') || u.startsWith('wss://'), {
      message: 'NEXT_PUBLIC_REALTIME_URL must be a ws:// or wss:// URL',
    })
    .default('ws://localhost:4000'),
});

export interface PublicConfig {
  realtimeUrl: string;
}

export function parsePublicConfig(env: Record<string, string | undefined>): PublicConfig {
  const parsed = PublicEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid apps/web env:\n${z.prettifyError(parsed.error)}`);
  }
  return { realtimeUrl: parsed.data.NEXT_PUBLIC_REALTIME_URL };
}

/**
 * The only place apps/web reads env. NEXT_PUBLIC_* vars must be referenced
 * literally so Next can inline them into the client bundle.
 */
export const publicConfig: PublicConfig = parsePublicConfig({
  NEXT_PUBLIC_REALTIME_URL: process.env.NEXT_PUBLIC_REALTIME_URL,
});

const postgresUrl = z
  .url()
  .refine((u) => u.startsWith('postgres://') || u.startsWith('postgresql://'), {
    message: 'must be a postgres:// or postgresql:// URL',
  });

const ServerEnvSchema = z
  .object({
    DATABASE_URL: postgresUrl,
    // Connections per server process; 1 on Vercel (each function instance has its own pool).
    DATABASE_POOL_MAX: DatabasePoolMaxSchema,
    // Signs and encrypts session cookies. Generate with: npx auth secret
    AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
    AUTH_GITHUB_ID: z.string().min(1, 'AUTH_GITHUB_ID is required (GitHub OAuth app client id)'),
    AUTH_GITHUB_SECRET: z.string().min(1, 'AUTH_GITHUB_SECRET is required'),
    // Signs the short-lived tickets the browser uses to open the realtime WebSocket.
    REALTIME_TICKET_SECRET: z
      .string()
      .min(32, 'REALTIME_TICKET_SECRET must be at least 32 characters'),
    // "off" in deployments: no recording audio is hosted (real-sales WAVs have no
    // stated license). The audio route then always 404s and the page says so.
    AUDIO_PLAYBACK: z.enum(['on', 'off']).default('on'),
    // Optional, comma-separated GitHub logins. If set, only they may use the app;
    // everyone else sees /invite-only. GitHub sign-in is otherwise open to anyone.
    ALLOWED_GITHUB_LOGINS: AllowedGithubLoginsSchema,
    // Where `pnpm ingest --with-audio` stored recordings' audio. Empty = the default.
    BLOB_STORE_DIR: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim())),
    // Live microphone mode (docs/live-mic.md): local only, shows /live and its nav link.
    // Refused in production and on Vercel; apps/realtime needs CUE_LIVE_MIC=on as well.
    CUE_LIVE_MIC: z.enum(['off', 'on']).default('off'),
    NODE_ENV: z.string().optional(),
    VERCEL: z.string().optional(),
  })
  .superRefine((e, ctx) => {
    if (e.CUE_LIVE_MIC !== 'off' && (e.NODE_ENV === 'production' || e.VERCEL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CUE_LIVE_MIC'],
        message:
          'live microphone mode is local-only: CUE_LIVE_MIC must be off in production and on Vercel',
      });
    }
  });

export interface ServerConfig {
  databaseUrl: string;
  /** Undefined = the driver's default. */
  databasePoolMax: number | undefined;
  authSecret: string;
  githubClientId: string;
  githubClientSecret: string;
  realtimeTicketSecret: string;
  /** Lowercased GitHub logins allowed to use the app; null = anyone who signs in. */
  allowedGithubLogins: string[] | null;
  /** False when AUDIO_PLAYBACK=off: recordings' audio is never served. */
  audioPlayback: boolean;
  /** Unset means the repo's ./data/blobs (resolved in server/blobs.ts, not here: this file is also client code). */
  blobStoreDir: string | undefined;
  /** CUE_LIVE_MIC=on (local development only): the /live page and its nav link exist. */
  liveMic: boolean;
}

export function parseServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const parsed = ServerEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid apps/web server env:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    authSecret: e.AUTH_SECRET,
    githubClientId: e.AUTH_GITHUB_ID,
    githubClientSecret: e.AUTH_GITHUB_SECRET,
    realtimeTicketSecret: e.REALTIME_TICKET_SECRET,
    allowedGithubLogins: e.ALLOWED_GITHUB_LOGINS,
    audioPlayback: e.AUDIO_PLAYBACK === 'on',
    blobStoreDir: e.BLOB_STORE_DIR,
    liveMic: e.CUE_LIVE_MIC === 'on',
  };
}

let cachedServerConfig: ServerConfig | undefined;

/**
 * Server-only secrets, parsed on first use. Lazy on purpose: this module is
 * also imported by client components (for publicConfig), where these vars
 * don't exist, and `next build` shouldn't need secrets just to compile.
 */
export function serverConfig(): ServerConfig {
  cachedServerConfig ??= parseServerConfig(process.env);
  return cachedServerConfig;
}
