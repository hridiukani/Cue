import {
  LlmError,
  type LlmClient,
  type LlmRequest,
  REASONING_MAX_TOKENS,
  SYSTEM_PROMPT_V1,
} from '@cue/suggest';
import { describe, expect, it } from 'vitest';
import { parseCases } from './cases';
import type { JudgeClient } from './judge';
import { LEGACY_JUDGE_SETTINGS, JudgeHttpError, STANDARD_MUST_NOT } from './judge';
import type { ResolvedCase } from './resolve';
import {
  backoffMs,
  FIRST_TOKEN_DEADLINE_MS,
  JudgeGate,
  runCases,
  type RunnerDeps,
  Semaphore,
} from './runner';
import { isUngraded, NOT_JUDGED } from './scoring';

/** Fake time: the fake model moves it forward as it "streams". */
class Clock {
  t = 0;
  now = () => this.t;
}

interface Script {
  error?: LlmError;
  firstTokenMs?: number;
  deltas?: string[];
}

/** A model that plays scripted answers in order (the last one repeats) and records requests. */
class FakeLlm implements LlmClient {
  readonly name = 'fake';
  readonly requests: LlmRequest[] = [];
  active = 0;
  maxActive = 0;
  constructor(
    private readonly clock: Clock,
    private readonly scripts: Script[],
  ) {}
  async *stream(req: LlmRequest): AsyncIterable<string> {
    const s = this.scripts[Math.min(this.requests.length, this.scripts.length - 1)] ?? {};
    this.requests.push(req);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await Promise.resolve(); // let other workers start
      if (s.error) throw s.error;
      this.clock.t += s.firstTokenMs ?? 200;
      for (const d of s.deltas ?? ['Ask what ', 'it costs today.']) {
        yield d;
        this.clock.t += 10;
      }
      req.onUsage?.({ promptTokens: 400, completionTokens: 60, reasoningTokens: 30 });
    } finally {
      this.active--;
    }
  }
}

const verdict = (score: number, violated = false) =>
  JSON.stringify({
    must: [{ id: 'M1', met: true }],
    mustNot: STANDARD_MUST_NOT.map((_, i) => ({
      id: `N${String(i + 1)}`,
      violated: violated && i === 0,
    })),
    score,
    rationale: 'fine',
  });

class FakeJudge implements JudgeClient {
  readonly model = 'judge-model';
  readonly settings = LEGACY_JUDGE_SETTINGS;
  calls = 0;
  constructor(private readonly answers: (string | Error)[] = [verdict(5)]) {}
  complete() {
    const a = this.answers[Math.min(this.calls, this.answers.length - 1)] ?? verdict(5);
    this.calls++;
    if (a instanceof Error) return Promise.reject(a);
    return Promise.resolve({
      text: a,
      usage: { promptTokens: 900, completionTokens: 90, reasoningTokens: 50 },
    });
  }
}

function makeCases(n: number): ResolvedCase[] {
  const lines = Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      id: `case-${String(i).padStart(2, '0')}`,
      status: 'DRAFT',
      category: 'price_objection',
      source: { dataset: 'd', license: 'apache-2.0', callId: 'c', utterances: [0, 1] },
      playbook: 'none',
      window: ['Rep: It is 400 a month.', 'Prospect: Too expensive.'],
      rubric: { must: ['Acknowledges the concern'] },
    }),
  );
  return parseCases(lines.join('\n')).map((c) => ({
    case: c,
    window: c.window ?? [],
    playbook: null,
    playbookText: null,
  }));
}

function deps(llm: LlmClient, judge: JudgeClient, clock: Clock, sleeps: number[] = []): RunnerDeps {
  return {
    llm,
    judge,
    now: clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      clock.t += ms;
      return Promise.resolve();
    },
    timeout: () => new AbortController().signal,
  };
}

const OPTS = {
  model: 'openai/gpt-oss-20b',
  promptVersion: 'suggest-v1',
  runsPerCase: 3,
  concurrency: 2,
};

describe('runCases', () => {
  it('runs every case N times and grades each line', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{ firstTokenMs: 250 }]);
    const judge = new FakeJudge();
    // Concurrency 1: the fake clock is shared, so parallel fake streams would add up.
    const records = await runCases(
      makeCases(2),
      { ...OPTS, concurrency: 1 },
      deps(llm, judge, clock),
    );
    expect(records.map((r) => r.runs.map((x) => x.attempt))).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
    const run = records[0]?.runs[0];
    expect(run).toMatchObject({
      raw: 'Ask what it costs today.',
      shown: 'Ask what it costs today.',
      pass: true,
      score: 5,
      firstTokenMs: 250,
      overDeadline: false,
      usage: { promptTokens: 400, completionTokens: 60, reasoningTokens: 30 },
      judgeUsage: { promptTokens: 900, completionTokens: 90, reasoningTokens: 50 },
    });
    expect(judge.calls).toBe(6);
  });

  it('generates without a judge (--no-judge): same lines, latency and cost, every line "not judged"', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{ firstTokenMs: 250 }]);
    const records = await runCases(
      makeCases(2),
      { ...OPTS, concurrency: 1 },
      {
        ...deps(llm, new FakeJudge(), clock),
        judge: null,
      },
    );
    expect(llm.requests).toHaveLength(6);
    const runs = records.flatMap((r) => r.runs);
    expect(runs).toHaveLength(6);
    for (const run of runs) {
      expect(run).toMatchObject({
        raw: 'Ask what it costs today.',
        shown: 'Ask what it costs today.',
        verdict: null,
        judgeError: NOT_JUDGED,
        judgeUsage: null,
        judgeSettings: null,
        firstTokenMs: 250,
        usage: { promptTokens: 400, completionTokens: 60, reasoningTokens: 30 },
        pass: false,
        score: null,
      });
      expect(run.checks.length).toBeGreaterThan(0); // deterministic checks still run
      expect(isUngraded(run)).toBe(true); // so pnpm eval rejudge picks it up later
    }
  });

  it('--no-judge sends the model exactly the same request as a judged run', async () => {
    const judgedClock = new Clock();
    const judged = new FakeLlm(judgedClock, [{}]);
    await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(judged, new FakeJudge(), judgedClock),
    );
    const bareClock = new Clock();
    const bare = new FakeLlm(bareClock, [{}]);
    await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      {
        ...deps(bare, new FakeJudge(), bareClock),
        judge: null,
      },
    );
    const strip = (r: LlmRequest | undefined) => ({ ...r, onUsage: undefined });
    expect(strip(bare.requests[0])).toEqual(strip(judged.requests[0]));
  });

  it('--no-judge leaves an empty answer as a scored failure, not "not judged"', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{ deltas: [''] }]);
    const records = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      {
        ...deps(llm, new FakeJudge(), clock),
        judge: null,
      },
    );
    expect(records[0]?.runs[0]).toMatchObject({ judgeError: null, score: 1, pass: false });
  });

  it('sends exactly what production sends: same prompt, sampling and reasoning settings', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{}]);
    await runCases(makeCases(1), { ...OPTS, runsPerCase: 1 }, deps(llm, new FakeJudge(), clock));
    const req = llm.requests[0];
    expect(req?.messages[0]?.content).toBe(SYSTEM_PROMPT_V1);
    expect(req?.messages.at(-1)?.content).toContain('Prospect: Too expensive.');
    expect(req).toMatchObject({
      model: 'openai/gpt-oss-20b',
      temperature: 0.3,
      maxTokens: REASONING_MAX_TOKENS,
      reasoningEffort: 'low',
      includeReasoning: false,
    });
  });

  it('never runs more than `concurrency` generations at once', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{}]);
    await runCases(makeCases(5), { ...OPTS, concurrency: 2 }, deps(llm, new FakeJudge(), clock));
    expect(llm.requests).toHaveLength(15);
    expect(llm.maxActive).toBe(2);
  });

  it('flags a first token later than the 1.5 s production deadline', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [{ firstTokenMs: FIRST_TOKEN_DEADLINE_MS + 1 }]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(llm, new FakeJudge(), clock),
    );
    expect(r?.runs[0]).toMatchObject({ overDeadline: true, firstTokenMs: 1501, pass: true });
  });

  it('waits out a 429 and retries; latency is the successful attempt only', async () => {
    const clock = new Clock();
    const sleeps: number[] = [];
    const llm = new FakeLlm(clock, [
      { error: new LlmError('rate_limited', 'rl', { status: 429, retryAfterMs: 2000 }) },
      { firstTokenMs: 300 },
    ]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(llm, new FakeJudge(), clock, sleeps),
    );
    expect(sleeps).toEqual([2000]);
    expect(r?.runs[0]).toMatchObject({ pass: true, firstTokenMs: 300, error: null });
  });

  it('--model-interval spaces the starts of generation calls; latency excludes the wait', async () => {
    const clock = new Clock();
    const starts: number[] = [];
    const llm = new FakeLlm(clock, [{ firstTokenMs: 250 }]);
    const stream = llm.stream.bind(llm);
    llm.stream = (req) => {
      starts.push(clock.t);
      return stream(req);
    };
    const records = await runCases(
      makeCases(2),
      { ...OPTS, runsPerCase: 2, concurrency: 2, modelMinIntervalMs: 13_000 },
      { ...deps(llm, new FakeJudge(), clock), judge: null },
    );
    expect(starts).toHaveLength(4);
    for (let i = 1; i < starts.length; i++) {
      expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBeGreaterThanOrEqual(13_000);
    }
    expect(records.flatMap((r) => r.runs)).toHaveLength(4);

    // Latency, with one worker (a shared fake clock would mix parallel streams): model time only.
    const clock1 = new Clock();
    const llm1 = new FakeLlm(clock1, [{ firstTokenMs: 250 }]);
    const one = await runCases(
      makeCases(2),
      { ...OPTS, runsPerCase: 1, concurrency: 1, modelMinIntervalMs: 13_000 },
      { ...deps(llm1, new FakeJudge(), clock1), judge: null },
    );
    expect(clock1.t).toBeGreaterThanOrEqual(13_000); // the second call did wait
    for (const run of one.flatMap((r) => r.runs)) expect(run.firstTokenMs).toBe(250);
  });

  it('--model-interval: a 429 holds every generation until its retry-after has passed', async () => {
    const clock = new Clock();
    const starts: number[] = [];
    const llm = new FakeLlm(clock, [
      { error: new LlmError('rate_limited', 'rl', { status: 429, retryAfterMs: 30_000 }) },
      {},
    ]);
    const stream = llm.stream.bind(llm);
    llm.stream = (req) => {
      starts.push(clock.t);
      return stream(req);
    };
    await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 2, concurrency: 1, modelMinIntervalMs: 1000 },
      { ...deps(llm, new FakeJudge(), clock), judge: null },
    );
    // First call at 0 → 429 (wait 30 s) → its retry, then the second run, both after the pause.
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThanOrEqual(30_000);
    expect(starts[2]).toBeGreaterThanOrEqual((starts[1] ?? 0) + 1000);
  });

  it('--max-retries: a patient run keeps a rate-limited line waiting until it gets through', async () => {
    const clock = new Clock();
    const rl = () => ({
      error: new LlmError('rate_limited', 'rl', { status: 429, retryAfterMs: 51_000 }),
    });
    const llm = new FakeLlm(clock, [...Array.from({ length: 20 }, rl), { firstTokenMs: 300 }]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1, concurrency: 1, maxRetries: 1000, maxWaitMs: 3_600_000 },
      { ...deps(llm, new FakeJudge(), clock), judge: null },
    );
    expect(llm.requests).toHaveLength(21);
    expect(r?.runs[0]).toMatchObject({ error: null, firstTokenMs: 300 });
  });

  it('--max-line-wait: gives a line up as an error once its total wait would pass the limit', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [
      {
        error: new LlmError('rate_limited', 'rate limited', { status: 429, retryAfterMs: 60_000 }),
      },
    ]);
    const gaveUp: boolean[] = [];
    const [r] = await runCases(
      makeCases(1),
      {
        ...OPTS,
        runsPerCase: 1,
        concurrency: 1,
        maxRetries: 1000,
        maxWaitMs: 3_600_000,
        maxLineWaitMs: 7_200_000,
      },
      {
        ...deps(llm, new FakeJudge(), clock),
        judge: null,
        onRateLimited: (_who, _ms, _info, g) => gaveUp.push(g),
      },
    );
    // 60 s waits: 120 fit in exactly 2 hours, the next one would pass it.
    expect(gaveUp.filter((g) => !g)).toHaveLength(120);
    expect(gaveUp.at(-1)).toBe(true);
    expect(r?.runs[0]?.error).toMatch(
      /rate limited \(gave up: this line would wait past 120\.0 min in total\)/,
    );
    expect(clock.t).toBeLessThanOrEqual(7_200_000);
  });

  it('a single wait over --max-wait still gives up without blaming the line limit', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [
      {
        error: new LlmError('rate_limited', 'rate limited', {
          status: 429,
          retryAfterMs: 4_000_000,
        }),
      },
    ]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1, concurrency: 1, maxWaitMs: 3_600_000, maxLineWaitMs: 7_200_000 },
      { ...deps(llm, new FakeJudge(), clock), judge: null },
    );
    expect(r?.runs[0]?.error).toBe('model: rate limited');
  });

  it('without --model-interval, generations start at once (no pacing)', async () => {
    const clock = new Clock();
    const sleeps: number[] = [];
    const llm = new FakeLlm(clock, [{}]);
    await runCases(
      makeCases(2),
      { ...OPTS, runsPerCase: 1, concurrency: 1 },
      {
        ...deps(llm, new FakeJudge(), clock, sleeps),
        judge: null,
      },
    );
    expect(sleeps).toEqual([]);
  });

  it("passes a model 429's rate-limit header values to onRateLimited", async () => {
    const clock = new Clock();
    const values = ['7', null, null, null, '8000', '120', '7.2s'];
    const llm = new FakeLlm(clock, [
      {
        error: new LlmError('rate_limited', 'rl', {
          status: 429,
          retryAfterMs: 7000,
          rateLimitValues: values,
          rateLimitMessage: 'tokens per day (TPD): Limit 200000',
        }),
      },
      {},
    ]);
    const seen: unknown[][] = [];
    await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      {
        ...deps(llm, new FakeJudge(), clock),
        judge: null,
        onRateLimited: (...args) => {
          seen.push(args);
        },
      },
    );
    expect(seen).toEqual([
      ['model', 7000, null, false, values, 'tokens per day (TPD): Limit 200000'],
    ]);
  });

  it('records a non-retryable model error as a failed run without asking the judge', async () => {
    const clock = new Clock();
    const judge = new FakeJudge();
    const llm = new FakeLlm(clock, [{ error: new LlmError('http', 'HTTP 500') }]);
    const [r] = await runCases(makeCases(1), { ...OPTS, runsPerCase: 1 }, deps(llm, judge, clock));
    expect(r?.runs[0]).toMatchObject({
      pass: false,
      score: null,
      error: 'model: HTTP 500',
      firstTokenMs: null,
    });
    expect(judge.calls).toBe(0);
  });

  it('gives up retrying 429s after maxRetries', async () => {
    const clock = new Clock();
    const llm = new FakeLlm(clock, [
      { error: new LlmError('rate_limited', 'rate limited', { status: 429, retryAfterMs: 100 }) },
    ]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1, maxRetries: 2 },
      deps(llm, new FakeJudge(), clock),
    );
    expect(llm.requests).toHaveLength(3);
    expect(r?.runs[0]?.error).toBe('model: rate limited');
  });

  it('waits out a rate-limited judge and reports each wait', async () => {
    const clock = new Clock();
    const sleeps: number[] = [];
    const limited = new JudgeHttpError(429, 'judge HTTP 429', 7000);
    const judge = new FakeJudge([limited, limited, verdict(4)]);
    const waits: [string, number][] = [];
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      {
        ...deps(new FakeLlm(clock, [{}]), judge, clock, sleeps),
        onRateLimited: (who, ms) => waits.push([who, ms]),
      },
    );
    expect(r?.runs[0]).toMatchObject({ pass: true, judgeError: null });
    expect(sleeps).toEqual([7000, 7000]);
    expect(waits).toEqual([
      ['judge', 7000],
      ['judge', 7000],
    ]);
  });

  it('records a run whose judge never answered as UNGRADED, keeping the line, latency and cost', async () => {
    const clock = new Clock();
    const limited = new JudgeHttpError(429, 'judge HTTP 429', 1000);
    const judge = new FakeJudge([limited, limited, limited]);
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1, maxRetries: 2 },
      deps(new FakeLlm(clock, [{}]), judge, clock),
    );
    const run = r?.runs[0];
    expect(run).toMatchObject({
      error: null,
      judgeError: 'judge HTTP 429',
      verdict: null,
      pass: false,
      score: null,
      reasons: ['ungraded: judge HTTP 429'],
    });
    expect(run?.shown).not.toBe('');
    expect(run?.firstTokenMs).not.toBeNull();
    expect(run && isUngraded(run)).toBe(true);
  });

  it('keeps judge calls under judgeConcurrency, separately from generation', async () => {
    const clock = new Clock();
    let active = 0;
    let maxActive = 0;
    const slowJudge: JudgeClient = {
      model: 'judge-model',
      settings: LEGACY_JUDGE_SETTINGS,
      async complete() {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 2));
        active--;
        return { text: verdict(5), usage: null };
      },
    };
    await runCases(
      makeCases(6),
      { ...OPTS, runsPerCase: 1, concurrency: 6, judgeConcurrency: 2 },
      deps(new FakeLlm(clock, [{}]), slowJudge, clock),
    );
    expect(maxActive).toBe(2);
  });

  it('scores an empty answer 1 and skips the judge', async () => {
    const clock = new Clock();
    const judge = new FakeJudge();
    const llm = new FakeLlm(clock, [{ deltas: ['  '] }]);
    const [r] = await runCases(makeCases(1), { ...OPTS, runsPerCase: 1 }, deps(llm, judge, clock));
    expect(r?.runs[0]).toMatchObject({ pass: false, score: 1, shown: '' });
    expect(judge.calls).toBe(0);
  });

  it('asks the judge once more after an unreadable verdict, then gives up', async () => {
    const clock = new Clock();
    const once = new FakeJudge(['nope', verdict(4)]);
    const [a] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(new FakeLlm(clock, [{}]), once, clock),
    );
    expect(a?.runs[0]).toMatchObject({ pass: true, score: 4 });
    expect(once.calls).toBe(2);
    // Both judge calls were billed, so both count toward the judge's cost.
    expect(a?.runs[0]?.judgeUsage).toEqual({
      promptTokens: 1800,
      completionTokens: 180,
      reasoningTokens: 100,
    });

    const never = new FakeJudge(['nope']);
    const [b] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(new FakeLlm(clock, [{}]), never, clock),
    );
    expect(b?.runs[0]).toMatchObject({
      pass: false,
      score: null,
      judgeError: 'judge did not return JSON',
    });
    expect(never.calls).toBe(2);
  });

  it('fails a line the judge says breaks a must-not, even with a high score', async () => {
    const clock = new Clock();
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(new FakeLlm(clock, [{}]), new FakeJudge([verdict(5, true)]), clock),
    );
    expect(r?.runs[0]).toMatchObject({ pass: false, score: 2 });
    expect(r?.runs[0]?.reasons).toContain('violates N1');
  });

  it('rejects a non-positive run count', async () => {
    const clock = new Clock();
    await expect(
      runCases(
        makeCases(1),
        { ...OPTS, runsPerCase: 0 },
        deps(new FakeLlm(clock, [{}]), new FakeJudge(), clock),
      ),
    ).rejects.toThrow(/positive integer/);
  });
});

describe('Semaphore', () => {
  it('lets at most `size` run at once and admits waiters in order', async () => {
    const sem = new Semaphore(1);
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = sem.run(
      () =>
        new Promise<void>((r) => {
          order.push('a start');
          release = r;
        }),
    );
    const second = sem.run(() => {
      order.push('b start');
      return Promise.resolve();
    });
    const third = sem.run(() => {
      order.push('c start');
      return Promise.resolve();
    });
    await Promise.resolve();
    expect(order).toEqual(['a start']);
    release();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['a start', 'b start', 'c start']);
  });

  it('releases its slot when the task throws', async () => {
    const sem = new Semaphore(1);
    await expect(sem.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(sem.run(() => Promise.resolve(42))).resolves.toBe(42);
  });
});

describe('backoffMs', () => {
  it('waits at least an exponential backoff (capped at 60 s), or the provider retry-after in full', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((a) => backoffMs(a, 1000))).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000,
    ]);
    expect(backoffMs(0, 7000)).toBe(7000); // the provider's retry-after wins when longer
    // Never shortened: retrying a "try again in 2 minutes" after 60 s only burns a retry.
    expect(backoffMs(1, 120_000)).toBe(120_000);
  });
});

describe('JudgeGate', () => {
  it('spaces judge calls by the pacing interval', async () => {
    const clock = new Clock();
    const starts: number[] = [];
    const gate = new JudgeGate(1, 12_000, {
      now: clock.now,
      sleep: (ms) => {
        clock.t += ms;
        return Promise.resolve();
      },
    });
    for (let i = 0; i < 3; i++) await gate.run(() => Promise.resolve(starts.push(clock.t)));
    expect(starts).toEqual([0, 12_000, 24_000]);
  });

  it('holds every judge call until a 429 retry-after has passed', async () => {
    const clock = new Clock();
    const gate = new JudgeGate(1, 0, {
      now: clock.now,
      sleep: (ms) => {
        clock.t += ms;
        return Promise.resolve();
      },
    });
    gate.pause(30_000);
    let startedAt = -1;
    await gate.run(() => Promise.resolve((startedAt = clock.t)));
    expect(startedAt).toBe(30_000);
  });

  it('fails every later call at once when exhausted', async () => {
    const gate = new JudgeGate(1, 0, { now: () => 0, sleep: () => Promise.resolve() });
    gate.exhausted = 'tokens per day spent';
    await expect(gate.run(() => Promise.resolve(1))).rejects.toThrow('tokens per day spent');
  });
});

describe('runCases with a spent daily quota', () => {
  it('stops waiting when the provider asks for more than maxWaitMs, and leaves the rest ungraded fast', async () => {
    const clock = new Clock();
    const sleeps: number[] = [];
    const daily = new JudgeHttpError(429, 'judge HTTP 429 (tokens per day)', 7 * 60_000, {
      kind: 'tokens per day',
      message: 'Rate limit reached ... on tokens per day (TPD): Limit 200000, Used 199900',
      retryAfterMs: 7 * 60_000,
      headers: {
        limitRequests: '1000',
        remainingRequests: '500',
        resetRequests: '1m',
        limitTokens: '8000',
        remainingTokens: '8000',
        resetTokens: '0s',
      },
    });
    const judge = new FakeJudge([daily]);
    const gaveUp: boolean[] = [];
    const records = await runCases(
      makeCases(3),
      { ...OPTS, runsPerCase: 1, concurrency: 1, maxWaitMs: 120_000 },
      {
        ...deps(new FakeLlm(clock, [{}, {}, {}]), judge, clock, sleeps),
        onRateLimited: (_who, _ms, _info, g) => gaveUp.push(g),
      },
    );
    expect(judge.calls).toBe(1); // the other two never hit the API
    expect(sleeps).toEqual([]); // and nobody sat through 7 minutes
    expect(gaveUp).toEqual([true]);
    const runs = records.flatMap((r) => r.runs);
    expect(runs.every((r) => isUngraded(r))).toBe(true);
    expect(runs[0]?.judgeError).toMatch(
      /^judge HTTP 429 \(tokens per day\): the provider asked to wait 7\.0 min, more than the 2\.0 min allowed$/,
    );
    expect(runs[0]?.judgeRateLimit?.kind).toBe('tokens per day');
    expect(runs[2]?.judgeError).toBe(runs[0]?.judgeError);
  });

  it('records the judge settings on every graded run', async () => {
    const clock = new Clock();
    const [r] = await runCases(
      makeCases(1),
      { ...OPTS, runsPerCase: 1 },
      deps(new FakeLlm(clock, [{}]), new FakeJudge(), clock),
    );
    expect(r?.runs[0]?.judgeSettings).toEqual(LEGACY_JUDGE_SETTINGS);
  });
});

describe('runCases: would_skip_in_production', () => {
  it('records, per case, whether production would skip its final prospect line', async () => {
    const clock = new Clock();
    const [short] = makeCases(1); // ends on "Too expensive." (2 words, no "?")
    if (!short) throw new Error('no case');
    const substantive: ResolvedCase = {
      ...short,
      case: { ...short.case, id: 'case-substantive' },
      window: [
        { speaker: 'rep', text: 'It is 400 a month.' },
        { speaker: 'prospect', text: 'That is more than we budgeted for this year.' },
      ],
    };
    const records = await runCases(
      [short, substantive],
      { ...OPTS, runsPerCase: 1, concurrency: 1 },
      deps(new FakeLlm(clock, [{}]), new FakeJudge(), clock),
    );
    expect(records.map((r) => [r.id, r.wouldSkipInProduction])).toEqual([
      ['case-00', true],
      ['case-substantive', false],
    ]);
    // Still generated and graded like any other case.
    expect(records[0]?.runs[0]?.verdict).not.toBeNull();
  });
});
