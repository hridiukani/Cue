/**
 * Offline sanity check of the synthetic corpus with local sherpa-onnx.
 *
 * Feeds each channel faster than real time and measures, in AUDIO time, how
 * long after each line's real speech end the endpoint fires. That is the
 * endpointer's own delay, without processing lag or wall-clock effects (the
 * real-time harness measures those). Also counts early splits, merges and
 * missed lines, and channel-level WER against the reference text.
 *
 *   npm run offline-check -- [--rule2 0.8] [--limit 20]
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sherpa from 'sherpa-onnx-node';
import {
  SYNTHETIC_AUDIO_LABEL,
  type AudioVariant,
  type SyntheticAudioManifest,
  parseSyntheticManifest,
} from '../../../apps/realtime/src/sources/stt/synthetic-audio';
import { decodeWav } from '../../../apps/realtime/src/sources/stt/wav';
import { loadSpikeConfig } from './config';
import {
  scoreChannel,
  summarizeScores as summarize,
  wordErrors,
} from '../../../apps/realtime/src/sources/stt/endpointing';

interface Final {
  text: string;
  atMs: number;
}

const { values: args } = parseArgs({
  options: {
    rule2: { type: 'string', default: '0.8' },
    limit: { type: 'string', default: '20' },
    dataset: { type: 'string', default: 'gwenshap/sales-transcripts' },
  },
});
const rule2 = Number(args.rule2);
const cfg = loadSpikeConfig();
const ASR = path.join(cfg.modelsDir, 'sherpa-onnx-streaming-zipformer-en-2023-06-26');
const CHUNK_MS = 20;

const recognizer = new sherpa.OnlineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: path.join(ASR, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
      decoder: path.join(ASR, 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx'),
      joiner: path.join(ASR, 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
    },
    tokens: path.join(ASR, 'tokens.txt'),
    numThreads: 4,
  },
  decodingMethod: 'greedy_search',
  enableEndpoint: 1,
  rule1MinTrailingSilence: 2.4,
  rule2MinTrailingSilence: rule2,
  rule3MinUtteranceLength: 20,
});

function runChannel(samples: Float32Array, sampleRate: number): Final[] {
  const stream = recognizer.createStream();
  const chunk = Math.round((sampleRate * CHUNK_MS) / 1000);
  const finals: Final[] = [];
  for (let i = 0; i < samples.length; i += chunk) {
    stream.acceptWaveform({ samples: samples.subarray(i, i + chunk), sampleRate });
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    if (recognizer.isEndpoint(stream)) {
      const text = recognizer.getResult(stream).text.trim();
      const atMs = (Math.min(i + chunk, samples.length) / sampleRate) * 1000;
      if (text) finals.push({ text, atMs });
      recognizer.reset(stream);
    }
  }
  return finals;
}

const root = path.join(cfg.blobDir, 'synthetic', ...args.dataset.split('/'));
const calls = readdirSync(root).slice(0, Number(args.limit));
const byVariant = new Map<AudioVariant, ReturnType<typeof scoreChannel>[]>();
const wer = new Map<AudioVariant, { errors: number; words: number }>();
let audioMs = 0;
let cpuMs = 0;
for (const id of calls) {
  const dir = path.join(root, id);
  const manifest: SyntheticAudioManifest = parseSyntheticManifest(
    readFileSync(path.join(dir, 'manifest.json'), 'utf8'),
  );
  for (const variant of ['clean', 'degraded'] as const) {
    const wav = decodeWav(readFileSync(path.join(dir, manifest.variants[variant])));
    for (const speaker of ['rep', 'prospect'] as const) {
      const ch = wav.channels[manifest.channels[speaker]];
      if (!ch) throw new Error(`${id}: missing ${speaker} channel`);
      const t0 = performance.now();
      const finals = runChannel(ch, wav.sampleRate);
      cpuMs += performance.now() - t0;
      audioMs += (ch.length / wav.sampleRate) * 1000;
      const lines = manifest.utterances.filter((u) => u.speaker === speaker);
      const list = byVariant.get(variant) ?? [];
      list.push(scoreChannel(lines, finals));
      byVariant.set(variant, list);
      const w = wordErrors(lines.map((u) => u.text).join(' '), finals.map((f) => f.text).join(' '));
      const acc = wer.get(variant) ?? { errors: 0, words: 0 };
      wer.set(variant, { errors: acc.errors + w.errors, words: acc.words + w.words });
    }
  }
}

console.log(`\n${SYNTHETIC_AUDIO_LABEL.toUpperCase()}`);
console.log(
  `sherpa-onnx streaming zipformer en-2023-06-26 int8, rule2MinTrailingSilence=${rule2}s, ` +
    `${calls.length} calls, audio-time endpointing (no wall clock), RTF ${(cpuMs / audioMs).toFixed(3)}\n`,
);
console.log(
  'variant   | lines | measured | p50 ms | p95 ms | max ms | early splits | merged | missed | WER',
);
for (const variant of ['clean', 'degraded'] as const) {
  const s = summarize(byVariant.get(variant) ?? []);
  const w = wer.get(variant) ?? { errors: 0, words: 1 };
  console.log(
    `${variant.padEnd(9)} | ${String(s.lines).padStart(5)} | ${String(s.delays.length).padStart(8)} | ` +
      `${String(s.p50).padStart(6)} | ${String(s.p95).padStart(6)} | ${String(s.max).padStart(6)} | ` +
      `${String(s.earlySplits).padStart(12)} | ${String(s.merged).padStart(6)} | ${String(s.missed).padStart(6)} | ` +
      `${((100 * w.errors) / w.words).toFixed(1)}%`,
  );
}
