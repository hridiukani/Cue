import { describe, expect, it } from 'vitest';
import { parsePublicConfig, parseServerConfig } from './config';

describe('parseServerConfig', () => {
  const env = {
    DATABASE_URL: 'postgres://cue:cue@localhost:5434/cue',
    AUTH_SECRET: 'x'.repeat(32),
    AUTH_GITHUB_ID: 'gh-id',
    AUTH_GITHUB_SECRET: 'gh-secret',
    REALTIME_TICKET_SECRET: 't'.repeat(32),
  };

  it('maps env vars to config', () => {
    expect(parseServerConfig(env)).toEqual({
      databaseUrl: env.DATABASE_URL,
      databasePoolMax: undefined,
      authSecret: env.AUTH_SECRET,
      githubClientId: 'gh-id',
      githubClientSecret: 'gh-secret',
      realtimeTicketSecret: env.REALTIME_TICKET_SECRET,
      allowedGithubLogins: null,
      audioPlayback: true,
      blobStoreDir: undefined,
      liveMic: false,
    });
  });

  describe('CUE_LIVE_MIC (live microphone mode)', () => {
    it('is off by default', () => {
      expect(parseServerConfig(env).liveMic).toBe(false);
      expect(parseServerConfig({ ...env, NODE_ENV: 'production' }).liveMic).toBe(false);
    });

    it('turns on in local development', () => {
      expect(
        parseServerConfig({ ...env, CUE_LIVE_MIC: 'on', NODE_ENV: 'development' }).liveMic,
      ).toBe(true);
    });

    it('is refused in production and on Vercel', () => {
      expect(() =>
        parseServerConfig({ ...env, CUE_LIVE_MIC: 'on', NODE_ENV: 'production' }),
      ).toThrow(/CUE_LIVE_MIC must be off in production/);
      expect(() => parseServerConfig({ ...env, CUE_LIVE_MIC: 'on', VERCEL: '1' })).toThrow(
        /CUE_LIVE_MIC/,
      );
    });

    it('rejects values other than off and on', () => {
      expect(() => parseServerConfig({ ...env, CUE_LIVE_MIC: 'yes' })).toThrow(/CUE_LIVE_MIC/);
    });
  });

  it('reads BLOB_STORE_DIR, treating an empty value as unset', () => {
    expect(parseServerConfig({ ...env, BLOB_STORE_DIR: ' /srv/blobs ' }).blobStoreDir).toBe(
      '/srv/blobs',
    );
    expect(parseServerConfig({ ...env, BLOB_STORE_DIR: '' }).blobStoreDir).toBeUndefined();
  });

  it('reads DATABASE_POOL_MAX (1 on Vercel)', () => {
    expect(parseServerConfig({ ...env, DATABASE_POOL_MAX: '1' }).databasePoolMax).toBe(1);
    expect(() => parseServerConfig({ ...env, DATABASE_POOL_MAX: 'many' })).toThrow(
      /DATABASE_POOL_MAX/,
    );
  });

  it('turns audio playback off with AUDIO_PLAYBACK=off (deployments host no audio)', () => {
    expect(parseServerConfig({ ...env, AUDIO_PLAYBACK: 'off' }).audioPlayback).toBe(false);
    expect(parseServerConfig({ ...env, AUDIO_PLAYBACK: 'on' }).audioPlayback).toBe(true);
    expect(() => parseServerConfig({ ...env, AUDIO_PLAYBACK: 'maybe' })).toThrow(/AUDIO_PLAYBACK/);
  });

  it('reads ALLOWED_GITHUB_LOGINS (invite-only), and rejects an invalid login', () => {
    expect(
      parseServerConfig({ ...env, ALLOWED_GITHUB_LOGINS: 'Octocat, hubot' }).allowedGithubLogins,
    ).toEqual(['octocat', 'hubot']);
    expect(() => parseServerConfig({ ...env, ALLOWED_GITHUB_LOGINS: 'ok,not ok' })).toThrow(
      /ALLOWED_GITHUB_LOGINS/,
    );
  });

  it('rejects a short AUTH_SECRET', () => {
    expect(() => parseServerConfig({ ...env, AUTH_SECRET: 'short' })).toThrow(/AUTH_SECRET/);
  });

  it('names every missing variable', () => {
    expect(() => parseServerConfig({})).toThrow(
      /DATABASE_URL[\s\S]*AUTH_SECRET[\s\S]*AUTH_GITHUB_ID[\s\S]*REALTIME_TICKET_SECRET/,
    );
  });
});

describe('parsePublicConfig', () => {
  it('defaults the realtime URL for local dev', () => {
    expect(parsePublicConfig({})).toEqual({ realtimeUrl: 'ws://localhost:4000' });
  });

  it('accepts wss:// URLs', () => {
    expect(
      parsePublicConfig({ NEXT_PUBLIC_REALTIME_URL: 'wss://rt.example.com' }).realtimeUrl,
    ).toBe('wss://rt.example.com');
  });

  it('rejects non-websocket URLs', () => {
    expect(() => parsePublicConfig({ NEXT_PUBLIC_REALTIME_URL: 'http://localhost:4000' })).toThrow(
      /ws:\/\//,
    );
  });
});
