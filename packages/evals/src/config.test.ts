import { describe, expect, it } from 'vitest';
import {
  JUDGE_PINNED,
  JUDGE_PROFILES,
  judgeProfile,
  loadEvalConfig,
  SELF_HOSTED_OLLAMA_PROFILE_NAME,
  useColor,
} from './config';
import { judgeSettingsKey, LEGACY_JUDGE_SETTINGS } from './judge';

describe('loadEvalConfig', () => {
  it('defaults to the production model and a different judge', () => {
    expect(loadEvalConfig({})).toEqual({
      groqApiKey: undefined,
      groqBaseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'openai/gpt-oss-20b',
      judgeModel: 'openai/gpt-oss-120b',
      judgeEndpoint: null,
      databaseUrl: undefined,
      invocationDir: process.cwd(),
    });
  });

  it('resolves output paths from where pnpm was invoked (INIT_CWD)', () => {
    expect(loadEvalConfig({ INIT_CWD: '/repo' }).invocationDir).toBe('/repo');
  });

  it('treats empty values as unset and reads overrides', () => {
    const c = loadEvalConfig({
      GROQ_API_KEY: ' gsk_x ',
      DATABASE_URL: '',
      EVAL_JUDGE_MODEL: 'qwen/qwen3.8-27b',
    });
    expect(c).toMatchObject({
      groqApiKey: 'gsk_x',
      databaseUrl: undefined,
      judgeModel: 'qwen/qwen3.8-27b',
    });
  });

  it('rejects a malformed base URL', () => {
    expect(() => loadEvalConfig({ GROQ_BASE_URL: 'not a url' })).toThrow(/GROQ_BASE_URL/);
  });
});

describe('the separate judge endpoint', () => {
  it('is read from JUDGE_BASE_URL, JUDGE_API_KEY and JUDGE_MODEL (the key is optional)', () => {
    expect(
      loadEvalConfig({ JUDGE_BASE_URL: 'http://judge.test:11434/v1', JUDGE_MODEL: 'gemma3:27b' })
        .judgeEndpoint,
    ).toEqual({ baseUrl: 'http://judge.test:11434/v1', apiKey: undefined, model: 'gemma3:27b' });
    expect(
      loadEvalConfig({ JUDGE_BASE_URL: 'http://judge.test/v1', JUDGE_API_KEY: 'k' }).judgeEndpoint,
    ).toMatchObject({ apiKey: 'k', model: undefined });
  });

  it('is off when JUDGE_BASE_URL is empty', () => {
    expect(
      loadEvalConfig({ JUDGE_BASE_URL: ' ', JUDGE_MODEL: 'gemma3:27b' }).judgeEndpoint,
    ).toBeNull();
  });

  it('rejects a malformed JUDGE_BASE_URL without repeating it', () => {
    const load = () => loadEvalConfig({ JUDGE_BASE_URL: 'secret-host no-scheme' });
    expect(load).toThrow(/JUDGE_BASE_URL/);
    expect(load).not.toThrow(/secret-host/);
  });
});

describe('judge profiles', () => {
  it('keeps the groq profile exactly the pinned Groq settings', () => {
    const groq = judgeProfile('groq');
    expect(groq).toMatchObject({
      endpoint: 'groq',
      intervalS: JUDGE_PINNED.intervalS,
      maxWaitS: JUDGE_PINNED.maxWaitS,
      tokenLimitParam: 'max_completion_tokens',
      allowsUnlicensedCases: true,
    });
    expect(judgeSettingsKey(groq.settings)).toBe(judgeSettingsKey(JUDGE_PINNED.settings));
  });

  it('defines the self-hosted Ollama profile once: no effort, temperature 0, a seed, no spacing, licensed cases only', () => {
    const p = judgeProfile(SELF_HOSTED_OLLAMA_PROFILE_NAME);
    expect(p).toMatchObject({
      endpoint: 'separate',
      intervalS: 0,
      tokenLimitParam: 'max_tokens',
      allowsUnlicensedCases: false,
      settings: { reasoningEffort: null, temperature: 0, seed: 7, profile: 'self-hosted-ollama' },
    });
    expect(judgeSettingsKey(p.settings)).toBe('self-hosted-ollama: none/512 temp 0 seed 7');
  });

  it('names each profile by its own key, and rejects an unknown one', () => {
    for (const [k, p] of Object.entries(JUDGE_PROFILES)) expect(p.name).toBe(k);
    expect(() => judgeProfile('openai')).toThrow(/Unknown --judge-profile "openai".*groq/);
  });
});

describe('useColor', () => {
  it('only colours a TTY without NO_COLOR', () => {
    expect(useColor(true, {})).toBe(true);
    expect(useColor(false, {})).toBe(false);
    expect(useColor(true, { NO_COLOR: '1' })).toBe(false);
  });
});

describe('JUDGE_PINNED', () => {
  it('pins one judge setting for every graded run (changing it means re-grading baselines)', () => {
    expect(JUDGE_PINNED).toEqual({
      settings: { reasoningEffort: 'low', maxCompletionTokens: 512 },
      intervalS: 12,
      maxWaitS: 120,
    });
    expect(judgeSettingsKey(JUDGE_PINNED.settings)).not.toBe(
      judgeSettingsKey(LEGACY_JUDGE_SETTINGS),
    );
  });
});
