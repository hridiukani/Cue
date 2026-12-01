import { describe, expect, it } from 'vitest';
import { judgeProfile } from './config';
import { createJudgeClient } from './judge-endpoint';

const okResponse = () => Response.json({ choices: [{ message: { content: '{}' } }], usage: null });

const config = {
  groqApiKey: 'gsk_test',
  groqBaseUrl: 'https://groq.test/openai/v1',
  judgeEndpoint: {
    baseUrl: 'http://10.1.2.3:11434/v1',
    apiKey: undefined,
    model: 'gemma3:27b',
  },
};

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function recorder() {
  const seen: Seen[] = [];
  const fetchFn = (url: string, init: RequestInit) => {
    seen.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    });
    return Promise.resolve(okResponse());
  };
  return { seen, fetchFn };
}

describe('createJudgeClient', () => {
  it('sends the self-hosted profile to JUDGE_BASE_URL, exactly as the profile says', async () => {
    const { seen, fetchFn } = recorder();
    const judge = createJudgeClient(
      judgeProfile('self-hosted-ollama'),
      'gemma3:27b',
      config,
      fetchFn,
    );
    await judge.complete([{ role: 'user', content: 'grade' }]);
    expect(seen[0]?.url).toBe('http://10.1.2.3:11434/v1/chat/completions');
    expect(seen[0]?.headers.authorization).toBeUndefined(); // no JUDGE_API_KEY: no header
    // No reasoning effort, temperature 0, a fixed seed, JSON only, Ollama's max_tokens.
    expect(seen[0]?.body).toEqual({
      model: 'gemma3:27b',
      messages: [{ role: 'user', content: 'grade' }],
      temperature: 0,
      max_tokens: 512,
      response_format: { type: 'json_object' },
      seed: 7,
    });
  });

  it('sends JUDGE_API_KEY as a bearer token when it is set', async () => {
    const { seen, fetchFn } = recorder();
    const judge = createJudgeClient(
      judgeProfile('self-hosted-ollama'),
      'gemma3:27b',
      { ...config, judgeEndpoint: { ...config.judgeEndpoint, apiKey: 'jk' } },
      fetchFn,
    );
    await judge.complete([{ role: 'user', content: 'grade' }]);
    expect(seen[0]?.headers.authorization).toBe('Bearer jk');
  });

  it('sends the groq profile to Groq with the pinned settings, unchanged', async () => {
    const { seen, fetchFn } = recorder();
    const judge = createJudgeClient(judgeProfile('groq'), 'openai/gpt-oss-120b', config, fetchFn);
    await judge.complete([{ role: 'user', content: 'grade' }]);
    expect(seen[0]?.url).toBe('https://groq.test/openai/v1/chat/completions');
    expect(seen[0]?.headers.authorization).toBe('Bearer gsk_test');
    expect(seen[0]?.body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: 'grade' }],
      temperature: 0,
      max_completion_tokens: 512,
      response_format: { type: 'json_object' },
      reasoning_effort: 'low',
      include_reasoning: false,
    });
  });

  it('refuses a model the endpoint does not serve, or a missing endpoint, without naming its address', () => {
    const profile = judgeProfile('self-hosted-ollama');
    const wrong = () => createJudgeClient(profile, 'gemma3:4b', config);
    expect(wrong).toThrow(/--judge-model gemma3:4b isn't the model the judge endpoint serves/);
    expect(wrong).not.toThrow(/10\.1\.2\.3/);
    expect(() =>
      createJudgeClient(profile, 'gemma3:27b', { ...config, judgeEndpoint: null }),
    ).toThrow(/JUDGE_BASE_URL is not set/);
    expect(() =>
      createJudgeClient(profile, 'gemma3:27b', {
        ...config,
        judgeEndpoint: { ...config.judgeEndpoint, model: undefined },
      }),
    ).toThrow(/JUDGE_MODEL is not set/);
    expect(() =>
      createJudgeClient(judgeProfile('groq'), 'openai/gpt-oss-120b', {
        ...config,
        groqApiKey: undefined,
      }),
    ).toThrow(/GROQ_API_KEY is not set/);
  });

  it('reports an unreachable endpoint by error code only, never its address', async () => {
    const judge = createJudgeClient(judgeProfile('self-hosted-ollama'), 'gemma3:27b', config, () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:11434'), {
            code: 'ECONNREFUSED',
            address: '10.1.2.3',
          }),
        }),
      ),
    );
    const err = await judge.complete([{ role: 'user', content: 'x' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('judge endpoint unreachable (ECONNREFUSED)');
    expect((err as Error).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toMatch(/10\.1\.2\.3/);
  });

  it('reports a timeout without the address', async () => {
    const judge = createJudgeClient(judgeProfile('self-hosted-ollama'), 'gemma3:27b', config, () =>
      Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    );
    await expect(judge.complete([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'judge endpoint timed out',
    );
  });
});
