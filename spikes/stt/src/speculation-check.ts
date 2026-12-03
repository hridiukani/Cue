/**
 * Speculative generation on interim transcripts: an ESTIMATE on SYNTHETIC SPEECH ONLY.
 * Local sherpa-onnx, audio time, no network: nothing here calls Groq or Deepgram.
 *
 * Replays the prospect channel of each synthetic call through sherpa and records
 * every change of the interim text. A speculative start fires when the
 * (non-empty) interim text has not changed for N ms; it fires again after the
 * text changes and is stable for N ms again.
 *
 *  - wasted start: the interim text changed after the start, before the final
 *    (more speech followed, or the recognizer added the last word late), so the
 *    speculative answer is thrown away. Each costs one model call
 *    (~TOKENS_PER_START tokens).
 *  - surviving start: a start whose text equals the final's. Per prospect line,
 *    head start = arrival of the final that closes the line - surviving start.
 *    A line whose final has no surviving start gets no head start.
 *  - wasted starts are split into "in speech" (fired while the line was still
 *    being spoken) and "after speech" (fired after the speech ended, on text
 *    still missing words).
 *
 * Nothing is built: this only says what a stability rule would have done with
 * sherpa's interims. Timing is audio time (the harness showed wall clock adds
 * ~40 ms for in-process sherpa).
 *
 *   npm run speculation-check -- [--limit 20] [--rule2 0.4,0.8] [--stable 150,250,350]
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sherpa from 'sherpa-onnx-node';
import { percentile } from '../../../apps/realtime/src/sources/stt/endpointing';
import {
  SYNTHETIC_AUDIO_LABEL,
  parseSyntheticManifest,
} from '../../../apps/realtime/src/sources/stt/synthetic-audio';
import { decodeWav } from '../../../apps/realtime/src/sources/stt/wav';
import { loadSpikeConfig } from './config';
import { SHERPA_MODEL } from './providers/sherpa';

const TOKENS_PER_START = 1000;
const CHUNK_MS = 20;

const { values: args } = parseArgs({
  options: {
    limit: { type: 'string', default: '20' },
    rule2: { type: 'string', default: '0.4,0.8' },
    stable: { type: 'string', default: '150,250,350' },
    dataset: { type: 'string', default: 'gwenshap/sales-transcripts' },
  },
});
const rule2s = args.rule2.split(',').map(Number);
const stables = args.stable.split(',').map(Number);
const cfg = loadSpikeConfig();
const dir = path.join(cfg.modelsDir, SHERPA_MODEL);

function recognizer(rule2: number) {
  return new sherpa.OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: path.join(dir, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
        decoder: path.join(dir, 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx'),
        joiner: path.join(dir, 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
      },
      tokens: path.join(dir, 'tokens.txt'),
      numThreads: 4,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: rule2,
    rule3MinUtteranceLength: 20,
  });
}

interface Start {
  atMs: number;
  text: string;
  /** Set when the segment ends: did the text change after this start? */
  wasted?: boolean;
}
interface Final {
  atMs: number;
  text: string;
  /** Per N: the start that survived to this final, if any. */
  survivor: Map<number, Start>;
}

/** One pass: finals, plus speculative starts for every N (starts don't affect recognition). */
function run(
  rec: ReturnType<typeof recognizer>,
  samples: Float32Array,
  sr: number,
): { finals: Final[]; starts: Map<number, Start[]> } {
  const stream = rec.createStream();
  const chunk = (sr * CHUNK_MS) / 1000;
  const finals: Final[] = [];
  const starts = new Map<number, Start[]>(stables.map((n) => [n, []]));
  const open = new Map<number, Start[]>(stables.map((n) => [n, []])); // starts in the current segment
  const fired = new Set<number>(); // N values already fired for the current text
  let text = '';
  let changedAt = 0;
  for (let i = 0; i < samples.length; i += chunk) {
    const atMs = (Math.min(i + chunk, samples.length) / sr) * 1000;
    stream.acceptWaveform({ samples: samples.subarray(i, i + chunk), sampleRate: sr });
    while (rec.isReady(stream)) rec.decode(stream);
    const now = rec.getResult(stream).text.trim();
    if (now !== text) {
      if (text) changeGaps.push(atMs - changedAt);
      text = now;
      changedAt = atMs;
      fired.clear();
    }
    if (text) {
      for (const n of stables) {
        if (!fired.has(n) && atMs - changedAt >= n) {
          fired.add(n);
          const st: Start = { atMs, text };
          starts.get(n)?.push(st);
          open.get(n)?.push(st);
        }
      }
    }
    if (rec.isEndpoint(stream)) {
      const final: Final = { atMs, text, survivor: new Map() };
      for (const n of stables) {
        for (const st of open.get(n) ?? []) {
          st.wasted = !text || st.text !== text;
          if (!st.wasted && !final.survivor.has(n)) final.survivor.set(n, st);
        }
        open.set(n, []);
      }
      if (text) finals.push(final);
      rec.reset(stream);
      text = '';
      changedAt = atMs;
      fired.clear();
    }
  }
  // Starts never followed by a final (audio ended mid-turn) count as wasted.
  for (const n of stables) for (const st of open.get(n) ?? []) st.wasted = true;
  return { finals, starts };
}

interface Tally {
  lines: number;
  headStarts: number[]; // ms, lines with a surviving start
  wasted: number;
  wastedInSpeech: number;
  starts: number;
}
const tallies = new Map<string, Tally>();
/** Gaps between consecutive interim text changes within a turn (the recognizer's update cadence). */
const changeGaps: number[] = [];
const tally = (key: string): Tally => {
  let t = tallies.get(key);
  if (!t) {
    t = { lines: 0, headStarts: [], wasted: 0, wastedInSpeech: 0, starts: 0 };
    tallies.set(key, t);
  }
  return t;
};

const root = path.join(cfg.blobDir, 'synthetic', ...args.dataset.split('/'));
const calls = readdirSync(root).sort().slice(0, Number(args.limit));

for (const rule2 of rule2s) {
  const rec = recognizer(rule2);
  for (const id of calls) {
    const m = parseSyntheticManifest(readFileSync(path.join(root, id, 'manifest.json'), 'utf8'));
    const lines = m.utterances.filter((u) => u.speaker === 'prospect');
    for (const variant of ['clean', 'degraded'] as const) {
      const wav = decodeWav(readFileSync(path.join(root, id, m.variants[variant])));
      const audio = wav.channels[m.channels.prospect];
      if (!audio) throw new Error(`${id}: missing prospect channel`);
      const { finals, starts } = run(rec, audio, wav.sampleRate);
      for (const n of stables) {
        const t = tally(`${rule2}|${variant}|${n}`);
        const s = starts.get(n) ?? [];
        t.starts += s.length;
        const wasted = s.filter((x) => x.wasted);
        t.wasted += wasted.length;
        t.wastedInSpeech += wasted.filter((x) =>
          lines.some((l) => x.atMs >= l.speechStartMs && x.atMs < l.speechEndMs),
        ).length;
        for (const line of lines) {
          t.lines++;
          const final = finals.find((f) => f.atMs >= line.speechEndMs);
          const survivor = final?.survivor.get(n);
          if (final && survivor) t.headStarts.push(final.atMs - survivor.atMs);
        }
      }
      process.stdout.write('.');
    }
  }
}

const fmt = (n: number | null) => (n === null ? '-' : String(Math.round(n)));
changeGaps.sort((a, b) => a - b);
const gapLine =
  `interim text changes every p10/p50/p90 ${fmt(percentile(changeGaps, 10))}/` +
  `${fmt(percentile(changeGaps, 50))}/${fmt(percentile(changeGaps, 90))} ms within a turn`;
console.log(`\n\n${SYNTHETIC_AUDIO_LABEL.toUpperCase()}. ESTIMATE, NOT A BUILT SYSTEM.`);
console.log(
  `sherpa-onnx (local), audio time, ${calls.length} calls, prospect lines only; ` +
    `a wasted start is costed at ${TOKENS_PER_START} tokens.`,
);
console.log(gapLine);
console.log(
  'rule2 | audio    | N ms | lines | with head start | head start p50/p95 | starts | wasted (in speech / after) | wasted rate | wasted tokens/call',
);
for (const [key, t] of tallies) {
  const [rule2, variant, n] = key.split('|');
  const sorted = [...t.headStarts].sort((a, b) => a - b);
  const pct = (x: number, of: number) => (of ? `${((100 * x) / of).toFixed(0)}%` : '-');
  console.log(
    `${String(rule2).padEnd(5)} | ${String(variant).padEnd(8)} | ${String(n).padStart(4)} | ` +
      `${String(t.lines).padStart(5)} | ${`${sorted.length} (${pct(sorted.length, t.lines)})`.padStart(15)} | ` +
      `${fmt(percentile(sorted, 50)).padStart(8)} / ${fmt(percentile(sorted, 95)).padEnd(7)} | ` +
      `${String(t.starts).padStart(6)} | ` +
      `${`${t.wasted} (${t.wastedInSpeech} / ${t.wasted - t.wastedInSpeech})`.padStart(26)} | ` +
      `${pct(t.wasted, t.starts).padStart(11)} | ` +
      `${String(Math.round((t.wasted * TOKENS_PER_START) / calls.length)).padStart(6)}`,
  );
}
