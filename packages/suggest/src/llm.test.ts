import { describe, expect, it } from 'vitest';
import { GroqClient, LlmError, type LlmRequest, RATE_LIMIT_HEADERS } from './llm';

const REQ: LlmRequest = {
  model: 'llama-3.1-8b-instant',
  messages: [{ role: 'user', content: 'hi' }],
  maxTokens: 48,
  temperature: 0.3,
  stop: ['\n'],
};

/** A streaming Response whose body arrives in the given raw pieces. */
function sse(pieces: string[], init: ResponseInit = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of pieces) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
  return new Response(body, { status: 200, ...init });
}

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

async function collect(
  client: GroqClient,
  signal = new AbortController().signal,
): Promise<string[]> {
  const out: string[] = [];
  for await (const d of client.stream(REQ, signal)) out.push(d);
  return out;
}

describe('GroqClient', () => {
  it('sends an OpenAI-compatible streaming request with a bearer token', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const client = new GroqClient({
      apiKey: 'gsk_test',
      baseUrl: 'https://api.groq.com/openai/v1/',
      fetch: (url, init) => {
        seen = { url, init };
        return Promise.resolve(sse(['data: [DONE]\n\n']));
      },
    });
    await collect(client);
    const s = seen as { url: string; init: RequestInit } | null;
    expect(s?.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((s?.init.headers as Record<string, string>).authorization).toBe('Bearer gsk_test');
    expect(JSON.parse(s?.init.body as string)).toEqual({
      model: 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      n: 1,
      max_completion_tokens: 48,
      temperature: 0.3,
      stop: ['\n'],
    });
  });

  it('yields deltas even when SSE events are split across network chunks', async () => {
    const whole =
      chunk('Ask ') + ': keep-alive\n\n' + chunk('what it ') + chunk('costs.') + 'data: [DONE]\n\n';
    const pieces = [whole.slice(0, 7), whole.slice(7, 40), whole.slice(40, 41), whole.slice(41)];
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.resolve(sse(pieces)),
    });
    expect(await collect(client)).toEqual(['Ask ', 'what it ', 'costs.']);
  });

  it('skips chunks with no content (role-only first chunk, final usage chunk)', async () => {
    const pieces = [
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n\n`,
      chunk('Hi'),
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], x_groq: { id: 'req_1' } })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.resolve(sse(pieces)),
    });
    expect(await collect(client)).toEqual(['Hi']);
  });

  describe('token usage', () => {
    async function usageFrom(pieces: string[]) {
      const seen: unknown[] = [];
      const client = new GroqClient({
        apiKey: 'k',
        baseUrl: 'http://x',
        fetch: () => Promise.resolve(sse(pieces)),
      });
      const out: string[] = [];
      for await (const d of client.stream(
        { ...REQ, onUsage: (u) => seen.push(u) },
        new AbortController().signal,
      )) {
        out.push(d);
      }
      return { out, seen };
    }

    it('reports the final chunk usage, including hidden reasoning tokens (Groq shape)', async () => {
      // Shape captured from a real Groq gpt-oss-20b stream on 2026-11-17.
      const usage = {
        queue_time: 0.05,
        prompt_tokens: 78,
        completion_tokens: 21,
        total_tokens: 99,
        completion_tokens_details: { reasoning_tokens: 7 },
      };
      const { out, seen } = await usageFrom([
        chunk('Hi'),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], x_groq: { id: 'r', usage }, usage })}\n\n`,
        'data: [DONE]\n\n',
      ]);
      expect(out).toEqual(['Hi']);
      expect(seen).toEqual([{ promptTokens: 78, completionTokens: 21, reasoningTokens: 7 }]);
    });

    it('reads usage from x_groq alone, and without reasoning details', async () => {
      const { seen } = await usageFrom([
        `data: ${JSON.stringify({ choices: [], x_groq: { usage: { prompt_tokens: 5, completion_tokens: 2 } } })}\n\n`,
        'data: [DONE]\n\n',
      ]);
      expect(seen).toEqual([{ promptTokens: 5, completionTokens: 2, reasoningTokens: null }]);
    });

    it('reports nothing when the provider sends no usage', async () => {
      const { seen } = await usageFrom([chunk('Hi'), 'data: [DONE]\n\n']);
      expect(seen).toEqual([]);
    });

    it('never sends the callback to the provider', async () => {
      let body = '';
      const client = new GroqClient({
        apiKey: 'k',
        baseUrl: 'http://x',
        fetch: (_url, init) => {
          body = init.body as string;
          return Promise.resolve(sse(['data: [DONE]\n\n']));
        },
      });
      for await (const _ of client.stream(
        { ...REQ, onUsage: () => undefined },
        new AbortController().signal,
      )) {
        // drain
      }
      expect(Object.keys(JSON.parse(body) as object)).not.toContain('onUsage');
    });
  });

  it('maps 429 to rate_limited with retry-after in ms', async () => {
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () =>
        Promise.resolve(
          new Response('slow down', { status: 429, headers: { 'retry-after': '2' } }),
        ),
    });
    await expect(collect(client)).rejects.toMatchObject({
      kind: 'rate_limited',
      opts: { status: 429, retryAfterMs: 2000 },
    });
  });

  it("keeps a 429's message without the organization id", async () => {
    const body = JSON.stringify({
      error: {
        message:
          'Rate limit reached for model `openai/gpt-oss-20b` in organization `org_01abcDEF` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199500, Requested 1260.',
        type: 'tokens',
      },
    });
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.resolve(new Response(body, { status: 429 })),
    });
    const err: unknown = await collect(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    const message = (err as LlmError).opts.rateLimitMessage ?? '';
    expect(message).toContain('tokens per day (TPD): Limit 200000, Used 199500');
    expect(message).toContain('org_…');
    expect(message).not.toContain('org_01abcDEF');
  });

  it('keeps the values of the rate-limit headers on a 429, in RATE_LIMIT_HEADERS order', async () => {
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () =>
        Promise.resolve(
          new Response('slow down', {
            status: 429,
            headers: {
              'retry-after': '7',
              'x-ratelimit-limit-tokens': '8000',
              'x-ratelimit-remaining-tokens': '120',
              'x-ratelimit-reset-tokens': '7.2s',
            },
          }),
        ),
    });
    expect(RATE_LIMIT_HEADERS[0]).toBe('retry-after');
    await expect(collect(client)).rejects.toMatchObject({
      opts: { rateLimitValues: ['7', null, null, null, '8000', '120', '7.2s'] },
    });
  });

  it('maps other HTTP errors, network errors and garbage chunks', async () => {
    const http = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.resolve(new Response('', { status: 503 })),
    });
    await expect(collect(http)).rejects.toMatchObject({ kind: 'http', opts: { status: 503 } });

    const net = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(collect(net)).rejects.toMatchObject({ kind: 'network' });

    const junk = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () => Promise.resolve(sse(['data: {not json\n\n'])),
    });
    await expect(collect(junk)).rejects.toMatchObject({ kind: 'bad_response' });

    const inStream = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () =>
        Promise.resolve(sse([`data: ${JSON.stringify({ error: { message: 'overloaded' } })}\n\n`])),
    });
    await expect(collect(inStream)).rejects.toMatchObject({ kind: 'http' });
  });

  it('reports an abort as aborted, not as a network error', async () => {
    const ac = new AbortController();
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const p = collect(client, ac.signal);
    ac.abort();
    const err: unknown = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ kind: 'aborted' });
  });

  it('sends reasoning settings only when given (reasoning models)', async () => {
    const bodies: unknown[] = [];
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: (_url, init) => {
        bodies.push(JSON.parse(init.body as string));
        return Promise.resolve(sse(['data: [DONE]\n\n']));
      },
    });
    const drain = async (req: LlmRequest) => {
      const out: string[] = [];
      for await (const d of client.stream(req, new AbortController().signal)) out.push(d);
      return out;
    };
    await drain(REQ);
    await drain({
      ...REQ,
      model: 'openai/gpt-oss-20b',
      maxTokens: 512,
      reasoningEffort: 'low',
      includeReasoning: false,
    });
    expect(bodies[0]).not.toHaveProperty('reasoning_effort');
    expect(bodies[0]).not.toHaveProperty('include_reasoning');
    expect(bodies[1]).toMatchObject({
      model: 'openai/gpt-oss-20b',
      max_completion_tokens: 512,
      reasoning_effort: 'low',
      include_reasoning: false,
    });
  });

  it("puts the provider's error message in the error (e.g. unknown model)", async () => {
    const client = new GroqClient({
      apiKey: 'k',
      baseUrl: 'http://x',
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                message:
                  'The model `llama-3.1-8b-instant` does not exist or you do not have access to it.',
                type: 'invalid_request_error',
                code: 'model_not_found',
              },
            }),
            { status: 404 },
          ),
        ),
    });
    await expect(collect(client)).rejects.toMatchObject({
      kind: 'http',
      opts: { status: 404 },
      message: expect.stringContaining('does not exist') as unknown,
    });
  });
});
