import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const REQUIRED = {
  DATABASE_URL: 'postgres://cue:cue@localhost:5434/cue',
  REALTIME_TICKET_SECRET: 's'.repeat(32),
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(REQUIRED)).toEqual({
      nodeEnv: 'development',
      host: 'localhost',
      port: 4000,
      logLevel: 'info',
      databaseUrl: REQUIRED.DATABASE_URL,
      databasePoolMax: undefined,
      ticketSecret: REQUIRED.REALTIME_TICKET_SECRET,
      allowedOrigins: ['http://localhost:3000'],
      groq: {
        apiKey: undefined,
        model: 'openai/gpt-oss-20b',
        baseUrl: 'https://api.groq.com/openai/v1',
      },
      suggestions: { firstTokenTimeoutMs: 1500, totalTimeoutMs: 5000 },
      stt: null,
      liveMic: null,
    });
  });

  describe('speech-to-text spike flag', () => {
    it('is off by default, and off means no STT config at all', () => {
      expect(loadConfig(REQUIRED).stt).toBeNull();
      expect(loadConfig({ ...REQUIRED, CUE_STT_PROVIDER: 'off' }).stt).toBeNull();
    });

    it('refuses anything but off in production', () => {
      for (const provider of ['local', 'deepgram']) {
        expect(() =>
          loadConfig({
            ...REQUIRED,
            NODE_ENV: 'production',
            CUE_STT_PROVIDER: provider,
            DEEPGRAM_API_KEY: 'dg_x',
          }),
        ).toThrow(/must be off in production/);
      }
      expect(
        loadConfig({ ...REQUIRED, NODE_ENV: 'production', CUE_STT_PROVIDER: 'off' }).stt,
      ).toBeNull();
    });

    it('rejects an unknown provider', () => {
      expect(() => loadConfig({ ...REQUIRED, CUE_STT_PROVIDER: 'assemblyai' })).toThrow(
        /CUE_STT_PROVIDER/,
      );
    });

    it('requires a Deepgram key for deepgram, and treats it as a cloud provider', () => {
      expect(() => loadConfig({ ...REQUIRED, CUE_STT_PROVIDER: 'deepgram' })).toThrow(
        /DEEPGRAM_API_KEY/,
      );
      const stt = loadConfig({
        ...REQUIRED,
        CUE_STT_PROVIDER: 'deepgram',
        DEEPGRAM_API_KEY: 'dg_x',
        STT_DEEPGRAM_ENDPOINTING_MS: '800',
      }).stt;
      expect(stt).toMatchObject({
        provider: 'deepgram',
        cloud: true,
        variant: 'clean',
        deepgram: { apiKey: 'dg_x', model: 'nova-3', endpointingMs: 800 },
      });
    });

    it('treats only local as on-machine', () => {
      const stt = loadConfig({
        ...REQUIRED,
        CUE_STT_PROVIDER: 'local',
        STT_LOCAL_RULE2_S: '0.4',
        STT_AUDIO_VARIANT: 'degraded',
      }).stt;
      expect(stt).toMatchObject({
        provider: 'local',
        cloud: false,
        variant: 'degraded',
        local: { rule2MinTrailingSilenceS: 0.4 },
      });
    });
  });

  describe('live microphone flag', () => {
    it('is off by default, and off means no live config at all', () => {
      expect(loadConfig(REQUIRED).liveMic).toBeNull();
      expect(loadConfig({ ...REQUIRED, CUE_LIVE_MIC: 'off' }).liveMic).toBeNull();
    });

    it('refuses anything but off in production, even with a key', () => {
      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'production',
          CUE_LIVE_MIC: 'on',
          DEEPGRAM_API_KEY: 'dg-test',
        }),
      ).toThrow(/CUE_LIVE_MIC must be off in production/);
      expect(loadConfig({ ...REQUIRED, NODE_ENV: 'production' }).liveMic).toBeNull();
    });

    it('rejects values other than off and on', () => {
      expect(() => loadConfig({ ...REQUIRED, CUE_LIVE_MIC: 'true' })).toThrow(/CUE_LIVE_MIC/);
    });

    it('requires a Deepgram key and always uses Deepgram at the spike setting', () => {
      expect(() => loadConfig({ ...REQUIRED, CUE_LIVE_MIC: 'on' })).toThrow(/DEEPGRAM_API_KEY/);
      const c = loadConfig({ ...REQUIRED, CUE_LIVE_MIC: 'on', DEEPGRAM_API_KEY: 'dg-test' });
      expect(c.liveMic?.stt).toMatchObject({
        provider: 'deepgram',
        cloud: true,
        deepgram: { apiKey: 'dg-test', model: 'nova-3', endpointingMs: 300 },
      });
      expect(c.liveMic?.maxSuggestionsPerSession).toBe(15);
      expect(c.liveMic?.resultsDir).toMatch(/live-mic$/);
      // Independent of the replay spike flag.
      expect(c.stt).toBeNull();
    });
  });

  it('reads Groq settings and treats an empty key as unset', () => {
    expect(loadConfig({ ...REQUIRED, GROQ_API_KEY: '' }).groq.apiKey).toBeUndefined();
    expect(
      loadConfig({ ...REQUIRED, GROQ_API_KEY: 'gsk_x', GROQ_MODEL: 'openai/gpt-oss-20b' }).groq,
    ).toMatchObject({ apiKey: 'gsk_x', model: 'openai/gpt-oss-20b' });
    expect(() => loadConfig({ ...REQUIRED, SUGGESTION_FIRST_TOKEN_TIMEOUT_MS: '5' })).toThrow(
      /SUGGESTION_FIRST_TOKEN_TIMEOUT_MS/,
    );
  });

  it('reads DATABASE_POOL_MAX (Supabase Session pooler: keep it small)', () => {
    expect(loadConfig({ ...REQUIRED, DATABASE_POOL_MAX: '5' }).databasePoolMax).toBe(5);
    expect(() => loadConfig({ ...REQUIRED, DATABASE_POOL_MAX: '0' })).toThrow(/DATABASE_POOL_MAX/);
  });

  it('coerces REALTIME_PORT from a string', () => {
    expect(loadConfig({ ...REQUIRED, REALTIME_PORT: '4100' }).port).toBe(4100);
  });

  it("falls back to the host's PORT (Render), with REALTIME_PORT taking precedence", () => {
    expect(loadConfig({ ...REQUIRED, PORT: '10000' }).port).toBe(10000);
    expect(loadConfig({ ...REQUIRED, PORT: '10000', REALTIME_PORT: '4100' }).port).toBe(4100);
    expect(() => loadConfig({ ...REQUIRED, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ ...REQUIRED, REALTIME_PORT: '99999' })).toThrow(/REALTIME_PORT/);
  });

  it('rejects an unknown log level', () => {
    expect(() => loadConfig({ ...REQUIRED, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });

  it('requires the database URL and a long enough ticket secret', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL[\s\S]*REALTIME_TICKET_SECRET/);
    expect(() => loadConfig({ ...REQUIRED, REALTIME_TICKET_SECRET: 'short' })).toThrow(
      /at least 32/,
    );
  });

  it('parses a comma-separated origin allowlist', () => {
    expect(
      loadConfig({
        ...REQUIRED,
        REALTIME_ALLOWED_ORIGINS: 'http://localhost:3000, https://cue.example.com',
      }).allowedOrigins,
    ).toEqual(['http://localhost:3000', 'https://cue.example.com']);
  });
});
