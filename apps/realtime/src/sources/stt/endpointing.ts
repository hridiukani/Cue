/**
 * Matching speech-to-text finals to the lines that were really spoken, on one
 * channel, online (one final at a time, as they arrive).
 *
 * When a final arrives at audio position `atMs`, the lines whose speech ended
 * since the previous final (prev < speechEndMs <= atMs) are the ones it closed:
 * - exactly one: a clean match; endpointing delay = atMs - speechEndMs.
 * - several: the endpointer merged them into one final. The delay is measured
 *   against the LAST of them (that is the end the final waited for); the
 *   others count as merged and get no delay sample.
 * - none: the final fired while a line was still being spoken (an early split,
 *   e.g. at a mid-sentence pause). No delay sample.
 * Lines that no final ever closed are missed.
 */

export interface SpokenLine {
  speechStartMs: number;
  speechEndMs: number;
}

export type FinalMatch =
  | { kind: 'line'; lineIndex: number; speechEndMs: number; delayMs: number; merged: number }
  | { kind: 'early' };

export class EndpointMatcher {
  private next = 0; // first line not yet closed by a final

  constructor(private readonly lines: readonly SpokenLine[]) {
    for (let i = 1; i < lines.length; i++) {
      if ((lines[i]?.speechEndMs ?? 0) < (lines[i - 1]?.speechEndMs ?? 0)) {
        throw new Error('EndpointMatcher: lines must be in order of speech end');
      }
    }
  }

  onFinal(atMs: number): FinalMatch {
    const first = this.next;
    while ((this.lines[this.next]?.speechEndMs ?? Infinity) <= atMs) this.next++;
    const closed = this.next - first;
    const lineIndex = this.next - 1;
    const line = this.lines[lineIndex];
    if (closed === 0 || !line) return { kind: 'early' };
    return {
      kind: 'line',
      lineIndex,
      speechEndMs: line.speechEndMs,
      delayMs: atMs - line.speechEndMs,
      merged: closed - 1,
    };
  }

  /** Lines no final has closed yet (call after the last final). */
  get unclosed(): number {
    return this.lines.length - this.next;
  }
}

export interface ChannelScore {
  lines: number;
  delays: number[];
  earlySplits: number;
  merged: number;
  missed: number;
}

/** Score a channel's finals (audio position of each, in order) against its spoken lines. */
export function scoreChannel(
  lines: readonly SpokenLine[],
  finals: readonly { atMs: number }[],
): ChannelScore {
  const m = new EndpointMatcher(lines);
  const score: ChannelScore = {
    lines: lines.length,
    delays: [],
    earlySplits: 0,
    merged: 0,
    missed: 0,
  };
  for (const f of finals) {
    const r = m.onFinal(f.atMs);
    if (r.kind === 'early') {
      score.earlySplits++;
    } else {
      score.delays.push(r.delayMs);
      score.merged += r.merged;
    }
  }
  score.missed = m.unclosed;
  return score;
}

export interface EndpointingSummary {
  lines: number;
  delays: number[];
  p50: number | null;
  p95: number | null;
  max: number | null;
  earlySplits: number;
  merged: number;
  missed: number;
}

export function summarizeScores(scores: readonly ChannelScore[]): EndpointingSummary {
  const delays = scores.flatMap((s) => s.delays).sort((a, b) => a - b);
  const sum = (k: 'lines' | 'earlySplits' | 'merged' | 'missed') =>
    scores.reduce((n, s) => n + s[k], 0);
  return {
    lines: sum('lines'),
    delays,
    p50: percentile(delays, 50),
    p95: percentile(delays, 95),
    max: delays.at(-1) ?? null,
    earlySplits: sum('earlySplits'),
    merged: sum('merged'),
    missed: sum('missed'),
  };
}

/** Nearest-rank percentile of an ascending array; null when empty. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

/** Lowercase words without punctuation, for WER. */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** Word-level edit distance against the reference (WER = errors / words). */
export function wordErrors(
  reference: string,
  hypothesis: string,
): { errors: number; words: number } {
  return editDistance(normalizeWords(reference), normalizeWords(hypothesis));
}

// ---------------------------------------------------------------- WER normalization
//
// Raw WER (normalizeWords) only lowercases and strips punctuation, so "$400,000"
// vs "four hundred thousand dollars" or "I'm" vs "I am" count as errors. The
// normalized WER spells numbers out, unifies okay/ok, expands contractions and
// joins "p m" into "pm", on both sides. Report both.

const ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES: [number, string][] = [
  [1_000_000_000, 'billion'],
  [1_000_000, 'million'],
  [1_000, 'thousand'],
  [100, 'hundred'],
];

/** A non-negative integer in words, e.g. 400000 -> "four hundred thousand". */
export function numberToWords(n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new Error(`numberToWords: ${n}`);
  if (n < 20) return ONES[n] ?? '';
  if (n < 100) {
    const t = TENS[Math.floor(n / 10)] ?? '';
    return n % 10 === 0 ? t : `${t} ${ONES[n % 10] ?? ''}`;
  }
  for (const [value, name] of SCALES) {
    if (n >= value) {
      const head = `${numberToWords(Math.floor(n / value))} ${name}`;
      const rest = n % value;
      return rest === 0 ? head : `${head} ${numberToWords(rest)}`;
    }
  }
  return '';
}

const ORDINALS: Record<string, string> = {
  one: 'first',
  two: 'second',
  three: 'third',
  five: 'fifth',
  eight: 'eighth',
  nine: 'ninth',
  twelve: 'twelfth',
};
function ordinal(words: string): string {
  const parts = words.split(' ');
  const last = parts.pop() ?? '';
  const ord = ORDINALS[last] ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`);
  return [...parts, ord].join(' ');
}

const CONTRACTIONS: Record<string, string> = {
  "can't": 'can not',
  "won't": 'will not',
  "shan't": 'shall not',
  "ain't": 'is not',
  "let's": 'let us',
  "it's": 'it is',
  "that's": 'that is',
  "there's": 'there is',
  "here's": 'here is',
  "what's": 'what is',
  "who's": 'who is',
  "he's": 'he is',
  "she's": 'she is',
  "where's": 'where is',
  "how's": 'how is',
};
const SUFFIXES: [RegExp, string][] = [
  [/n't$/, ' not'],
  [/'re$/, ' are'],
  [/'ve$/, ' have'],
  [/'ll$/, ' will'],
  [/'m$/, ' am'],
  [/'d$/, ' would'],
];

function expandNumbers(text: string): string {
  return text
    .replace(/\b24\/7\b/g, ' twenty four seven ')
    .replace(/(\d+)\s*-\s*(\d+)/g, '$1 to $2')
    .replace(/\$\s?([\d,]+(?:\.\d+)?)/g, '$1 dollars')
    .replace(/([\d.]+)\s?%/g, '$1 percent')
    .replace(
      /(\d[\d,]*)(?:\.(\d+))?(st|nd|rd|th)?/g,
      (_m, int: string, frac?: string, ord?: string) => {
        let words = numberToWords(Number(int.replace(/,/g, '')));
        if (ord) words = ordinal(words);
        if (frac) {
          // frac matched \d+, so it is ASCII digits only.
          const digits = Array.from({ length: frac.length }, (_, i) => ONES[Number(frac[i])] ?? '');
          words += ` point ${digits.join(' ')}`;
        }
        return ` ${words} `;
      },
    );
}

/** Words for normalized WER (see above). */
export function normalizeForWer(text: string): string[] {
  const words = expandNumbers(text.toLowerCase().replace(/[‘’]/g, "'"))
    .replace(/\bo\.k\.?/g, 'okay')
    .replace(/\b([ap])\.\s?m\b\.?/g, '$1m')
    .replace(/[^a-z0-9']+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .flatMap((w) => {
      const t = w.replace(/^'+|'+$/g, '');
      if (t === 'ok') return ['okay'];
      const fixed = CONTRACTIONS[t];
      if (fixed) return fixed.split(' ');
      for (const [re, rep] of SUFFIXES) if (re.test(t)) return t.replace(re, rep).split(' ');
      return [t.replace(/'/g, '')]; // possessives: "today's" -> "todays"
    })
    .filter(Boolean);
  // "p m" / "a m" -> "pm" / "am" when it follows a number word or stands alone.
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    if ((w === 'p' || w === 'a') && words[i + 1] === 'm') {
      out.push(`${w}m`);
      i++;
    } else {
      out.push(w);
    }
  }
  return out;
}

/** Word errors after normalizeForWer on both sides. */
export function normalizedWordErrors(
  reference: string,
  hypothesis: string,
): { errors: number; words: number } {
  return editDistance(normalizeForWer(reference), normalizeForWer(hypothesis));
}

function editDistance(
  ref: readonly string[],
  hyp: readonly string[],
): { errors: number; words: number } {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      const sub = (prev[j - 1] ?? 0) + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
      cur.push(Math.min(sub, (prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1));
    }
    prev = cur;
  }
  return { errors: prev[hyp.length] ?? 0, words: ref.length };
}
