import type { ChatMessage } from '@cue/suggest';
import { describe, expect, it } from 'vitest';
import { parseCases } from './cases';
import { judgeProfile } from './config';
import { STANDARD_MUST_NOT, type JudgeClient } from './judge';
import {
  buildTruncationMessages,
  checkJudge,
  longestJudgePromptChars,
  TRUNCATION_FACTOR,
} from './judge-check';
import type { ResolvedCase } from './resolve';

const [c1] = parseCases(
  JSON.stringify({
    id: 'price-01',
    status: 'DRAFT',
    category: 'price_objection',
    source: { dataset: 'd', license: 'apache-2.0', callId: 'c', utterances: [0, 1] },
    playbook: 'none',
    window: ['Rep: It is 400 a month.', 'Prospect: Too expensive.'],
    rubric: { must: ['Acknowledges the concern', 'Asks a question'] },
  }),
);
if (!c1) throw new Error('fixture');
const sample: ResolvedCase = {
  case: c1,
  window: [
    { speaker: 'rep', text: 'It is 400 a month.' },
    { speaker: 'prospect', text: 'Too expensive.' },
  ],
  playbook: null,
  playbookText: null,
};

const verdict = JSON.stringify({
  must: [
    { id: 'M1', met: true },
    { id: 'M2', met: true },
  ],
  mustNot: STANDARD_MUST_NOT.map((_, i) => ({ id: `N${String(i + 1)}`, violated: false })),
  score: 4,
  rationale: 'Acknowledges and asks.',
});

/**
 * A fake server with a context window of `contextChars`: like Ollama, it keeps
 * the END of a prompt that is too long, so the start is lost.
 */
class WindowedJudge implements JudgeClient {
  readonly model = 'gemma3:27b';
  readonly settings = judgeProfile('self-hosted-ollama').settings;
  readonly prompts: string[] = [];
  constructor(private readonly contextChars: number) {}
  complete(messages: ChatMessage[]) {
    const text = messages.map((m) => m.content).join('\n');
    this.prompts.push(text);
    const kept = text.slice(-this.contextChars);
    if (kept.includes('Rubric. The line MUST')) {
      return Promise.resolve({ text: verdict, usage: null });
    }
    const code = /code word[^:]*: (CUE-[A-Z0-9]+)/.exec(kept)?.[1] ?? 'unknown';
    return Promise.resolve({
      text: JSON.stringify({ codeWord: code }),
      usage: {
        promptTokens: Math.round(kept.length / 4),
        completionTokens: 5,
        reasoningTokens: null,
      },
    });
  }
}

describe('judge-check', () => {
  it('puts the code word at the very start and the question at the very end', () => {
    const m = buildTruncationMessages('CUE-ABC123', ['Rep: hello.', 'Prospect: hi.'], 5000);
    const user = m[1]?.content ?? '';
    expect(
      user.startsWith('Remember this code word, you will be asked for it at the end: CUE-ABC123'),
    ).toBe(true);
    expect(user.trimEnd().endsWith('{"codeWord":"..."}')).toBe(true);
    expect(m.reduce((n, x) => n + x.content.length, 0)).toBeGreaterThanOrEqual(5000);
    expect(user.match(/CUE-ABC123/g)).toHaveLength(1);
  });

  it('passes on a server whose context fits the long prompt', async () => {
    const judge = new WindowedJudge(1_000_000);
    const r = await checkJudge(judge, {
      sample,
      line: 'Fair. What would it replace?',
      cases: [sample],
      codeWord: 'CUE-1A2B',
    });
    expect(r.verdict).toMatchObject({ ok: true, score: 4, caseId: 'price-01' });
    expect(r.truncation).toMatchObject({ ok: true });
    expect(r.truncation.promptChars).toBeGreaterThanOrEqual(
      TRUNCATION_FACTOR * longestJudgePromptChars([sample]),
    );
    expect(judge.prompts[0]).toContain('<<<Fair. What would it replace?>>>');
  });

  it('fails the truncation test on a server that silently cuts the start of a long prompt', async () => {
    const judgePromptChars = longestJudgePromptChars([sample]);
    // Big enough for a judge prompt, too small for twice that.
    const judge = new WindowedJudge(Math.round(judgePromptChars * 1.5));
    const r = await checkJudge(judge, {
      sample,
      line: 'Fair.',
      cases: [sample],
      codeWord: 'CUE-1A2B',
    });
    expect(r.verdict.ok).toBe(true);
    expect(r.truncation).toMatchObject({ ok: false, answer: '{"codeWord":"unknown"}' });
    expect(r.truncation.detail).toMatch(/start of the prompt was probably cut off/);
  });

  it('reports an unreadable verdict and a failed call as failures, not crashes', async () => {
    const judge: JudgeClient = {
      model: 'gemma3:27b',
      settings: judgeProfile('self-hosted-ollama').settings,
      complete: (messages) =>
        (messages[1]?.content ?? '').includes('Rubric.')
          ? Promise.resolve({ text: 'Sure! Here is my grade: 4', usage: null })
          : Promise.reject(new Error('judge endpoint unreachable (ECONNREFUSED)')),
    };
    const r = await checkJudge(judge, {
      sample,
      line: 'Fair.',
      cases: [sample],
      codeWord: 'CUE-1A2B',
    });
    expect(r.verdict).toMatchObject({ ok: false, detail: 'judge did not return JSON' });
    expect(r.truncation).toMatchObject({
      ok: false,
      detail: 'judge endpoint unreachable (ECONNREFUSED)',
    });
  });
});
