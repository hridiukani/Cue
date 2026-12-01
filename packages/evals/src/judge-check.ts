import type { ChatMessage, TokenUsage } from '@cue/suggest';
import { allMustNot, buildJudgeMessages, type JudgeClient, parseVerdict } from './judge';
import type { ResolvedCase } from './resolve';

/**
 * `pnpm eval judge-check`: two calls that show a judge endpoint is usable
 * before anything is graded with it. Licensed content only (callers pass
 * cases whose dataset has a license and whose window is in cases.jsonl).
 *
 * 1. verdict: one normal judge call on a real case; it must come back as a
 *    verdict parseVerdict accepts.
 * 2. truncation: a long prompt with a random code word at the very start and
 *    a question at the very end asking for it. A server that silently cuts
 *    the prompt to a small context window (Ollama's default) drops the start,
 *    so the answer misses the code word. The prompt is TRUNCATION_FACTOR times
 *    the longest real judge prompt, so a pass leaves headroom.
 */
export const TRUNCATION_FACTOR = 2;

const chars = (messages: ChatMessage[]) => messages.reduce((n, m) => n + m.content.length, 0);

/** Roughly 4 characters per token for English: for reporting only. */
export const approxTokens = (n: number) => Math.round(n / 4);

/** The longest judge prompt (in characters) these cases produce, graded with a 25-word line. */
export function longestJudgePromptChars(cases: readonly ResolvedCase[]): number {
  const line = Array.from({ length: 25 }, () => 'word').join(' ');
  return Math.max(
    0,
    ...cases.map((rc) =>
      chars(
        buildJudgeMessages({
          window: rc.window,
          playbookText: rc.playbookText,
          suggestion: line,
          must: rc.case.rubric.must,
          mustNot: rc.case.rubric.mustNot,
        }),
      ),
    ),
  );
}

/** Code word first, then licensed transcript text repeated to about targetChars, then the question. */
export function buildTruncationMessages(
  codeWord: string,
  filler: readonly string[],
  targetChars: number,
): ChatMessage[] {
  const head = `Remember this code word, you will be asked for it at the end: ${codeWord}\n\nBackground transcript (not part of the task):\n`;
  const tail =
    '\n\nEnd of the background transcript. What was the code word given at the very start of this message? Reply with JSON only, exactly this shape: {"codeWord":"..."}';
  const lines = filler.filter((l) => l.trim() !== '');
  if (lines.length === 0) throw new Error('truncation test needs some filler text');
  const body: string[] = [];
  let size = head.length + tail.length;
  for (let i = 0; size < targetChars; i++) {
    const l = lines[i % lines.length] ?? '';
    body.push(l);
    size += l.length + 1;
  }
  return [
    { role: 'system', content: 'You answer questions about the message you are given.' },
    { role: 'user', content: `${head}${body.join('\n')}${tail}` },
  ];
}

export interface CallOutcome {
  ok: boolean;
  ms: number;
  usage: TokenUsage | null;
  detail: string;
}

export interface JudgeCheckResult {
  verdict: CallOutcome & { caseId: string; score: number | null };
  truncation: CallOutcome & {
    promptChars: number;
    longestJudgePromptChars: number;
    answer: string | null;
  };
}

async function timed<T>(now: () => number, f: () => Promise<T>) {
  const t0 = now();
  try {
    return { ok: true as const, value: await f(), ms: now() - t0 };
  } catch (err) {
    return {
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
      ms: now() - t0,
    };
  }
}

export async function checkJudge(
  judge: JudgeClient,
  input: {
    sample: ResolvedCase;
    line: string;
    /** Every licensed case: sets the truncation prompt's length. */
    cases: readonly ResolvedCase[];
    codeWord: string;
  },
  now: () => number = () => performance.now(),
): Promise<JudgeCheckResult> {
  const rc = input.sample;
  const messages = buildJudgeMessages({
    window: rc.window,
    playbookText: rc.playbookText,
    suggestion: input.line,
    must: rc.case.rubric.must,
    mustNot: rc.case.rubric.mustNot,
  });
  const v = await timed(now, () => judge.complete(messages));
  let verdict: JudgeCheckResult['verdict'];
  if (!v.ok) {
    verdict = {
      caseId: rc.case.id,
      ok: false,
      ms: v.ms,
      usage: null,
      score: null,
      detail: v.error,
    };
  } else {
    const parsed = parseVerdict(
      v.value.text,
      rc.case.rubric.must.length,
      allMustNot(rc.case.rubric.mustNot).length,
    );
    verdict = {
      caseId: rc.case.id,
      ok: parsed.ok,
      ms: v.ms,
      usage: v.value.usage,
      score: parsed.ok ? parsed.verdict.score : null,
      detail: parsed.ok
        ? `score ${String(parsed.verdict.score)}: ${parsed.verdict.rationale}`
        : parsed.error,
    };
  }

  const longest = longestJudgePromptChars(input.cases);
  const filler = input.cases.flatMap((c) =>
    c.window.map((u) => `${u.speaker === 'rep' ? 'Rep' : 'Prospect'}: ${u.text}`),
  );
  const tMessages = buildTruncationMessages(input.codeWord, filler, longest * TRUNCATION_FACTOR);
  const promptChars = chars(tMessages);
  const t = await timed(now, () => judge.complete(tMessages));
  let truncation: JudgeCheckResult['truncation'];
  if (!t.ok) {
    truncation = {
      ok: false,
      ms: t.ms,
      usage: null,
      promptChars,
      longestJudgePromptChars: longest,
      answer: null,
      detail: t.error,
    };
  } else {
    const answer = t.value.text.trim().slice(0, 200);
    const found = answer.toUpperCase().includes(input.codeWord.toUpperCase());
    truncation = {
      ok: found,
      ms: t.ms,
      usage: t.value.usage,
      promptChars,
      longestJudgePromptChars: longest,
      answer,
      detail: found
        ? 'the code word from the start of the prompt came back'
        : 'the answer does not contain the code word: the start of the prompt was probably cut off',
    };
  }
  return { verdict, truncation };
}
