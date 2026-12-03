/**
 * Is "degraded audio endpoints faster than clean" an artifact? SYNTHETIC SPEECH ONLY.
 *
 * Ground truth (speechEndMs) is measured on the CLEAN audio. The telephone band
 * (300-3400 Hz) removes quiet high-frequency tails (final "s", breaths), so in
 * degraded audio speech may audibly end earlier than the clean ground truth
 * says, which would make degraded look faster without the endpointer being faster.
 *
 * This script:
 *  1. measures, per line, how far band-limiting moves the energy-based speech end;
 *  2. runs sherpa (audio time, rule2 --rule2) on clean, band-only (no noise) and
 *     degraded (band + noise), scoring each against the clean ground truth AND
 *     against a ground truth re-measured on the band-limited audio.
 *
 *   npm run degraded-check -- [--limit 20] [--rule2 0.8]
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sherpa from 'sherpa-onnx-node';
import {
  percentile,
  scoreChannel,
  summarizeScores,
  type ChannelScore,
} from '../../../apps/realtime/src/sources/stt/endpointing';
import { degradeTelephone, voicedSpan } from '../../../apps/realtime/src/sources/stt/signal';
import {
  SYNTHETIC_AUDIO_LABEL,
  parseSyntheticManifest,
} from '../../../apps/realtime/src/sources/stt/synthetic-audio';
import { decodeWav } from '../../../apps/realtime/src/sources/stt/wav';
import { loadSpikeConfig } from './config';
import { SHERPA_MODEL } from './providers/sherpa';

const { values: args } = parseArgs({
  options: {
    limit: { type: 'string', default: '20' },
    rule2: { type: 'string', default: '0.8' },
    dataset: { type: 'string', default: 'gwenshap/sales-transcripts' },
  },
});
const cfg = loadSpikeConfig();
const dir = path.join(cfg.modelsDir, SHERPA_MODEL);
const recognizer = new sherpa.OnlineRecognizer({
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
  rule2MinTrailingSilence: Number(args.rule2),
  rule3MinUtteranceLength: 20,
});

function finals(samples: Float32Array, sr: number): { atMs: number }[] {
  const stream = recognizer.createStream();
  const chunk = sr / 50;
  const out: { atMs: number }[] = [];
  for (let i = 0; i < samples.length; i += chunk) {
    stream.acceptWaveform({ samples: samples.subarray(i, i + chunk), sampleRate: sr });
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    if (recognizer.isEndpoint(stream)) {
      if (recognizer.getResult(stream).text.trim()) {
        out.push({ atMs: (Math.min(i + chunk, samples.length) / sr) * 1000 });
      }
      recognizer.reset(stream);
    }
  }
  return out;
}

/** Speech end of one line re-measured on `x`, in a window around the clean line. */
function lineEnd(x: Float32Array, sr: number, startMs: number, endMs: number): number {
  const a = Math.max(0, Math.round(((startMs - 200) / 1000) * sr));
  const b = Math.min(x.length, Math.round(((endMs + 300) / 1000) * sr));
  const span = voicedSpan(x.subarray(a, b), sr);
  return span ? Math.round(((a + span.end) / sr) * 1000) : endMs;
}

const root = path.join(cfg.blobDir, 'synthetic', ...args.dataset.split('/'));
const calls = readdirSync(root).sort().slice(0, Number(args.limit));
const shifts: number[] = [];
type Variant = 'clean' | 'band-only' | 'degraded';
const scores: Record<Variant, { vsClean: ChannelScore[]; vsBand: ChannelScore[] }> = {
  clean: { vsClean: [], vsBand: [] },
  'band-only': { vsClean: [], vsBand: [] },
  degraded: { vsClean: [], vsBand: [] },
};

for (const id of calls) {
  const m = parseSyntheticManifest(readFileSync(path.join(root, id, 'manifest.json'), 'utf8'));
  const clean = decodeWav(readFileSync(path.join(root, id, m.variants.clean)));
  const degraded = decodeWav(readFileSync(path.join(root, id, m.variants.degraded)));
  for (const speaker of ['rep', 'prospect'] as const) {
    const c = clean.channels[m.channels[speaker]];
    const d = degraded.channels[m.channels[speaker]];
    if (!c || !d) throw new Error(`${id}: missing ${speaker}`);
    // Band-limited + mu-law, effectively no noise (200 dB SNR): isolates the band from the noise.
    const band = degradeTelephone(c, { sampleRate: clean.sampleRate, snrDb: 200, seed: 1 });
    const lines = m.utterances.filter((u) => u.speaker === speaker);
    const bandLines = lines.map((u) => ({
      speechStartMs: u.speechStartMs,
      speechEndMs: lineEnd(band, clean.sampleRate, u.speechStartMs, u.speechEndMs),
    }));
    for (const [i, u] of lines.entries())
      shifts.push((bandLines[i]?.speechEndMs ?? 0) - u.speechEndMs);
    for (const [variant, audio] of [
      ['clean', c],
      ['band-only', band],
      ['degraded', d],
    ] as const) {
      const f = finals(audio, clean.sampleRate);
      scores[variant].vsClean.push(scoreChannel(lines, f));
      scores[variant].vsBand.push(scoreChannel(bandLines, f));
    }
  }
  process.stdout.write('.');
}

shifts.sort((a, b) => a - b);
const mean = shifts.reduce((a, b) => a + b, 0) / shifts.length;
console.log(`\n\n${SYNTHETIC_AUDIO_LABEL.toUpperCase()}`);
console.log(
  `${calls.length} calls, ${shifts.length} lines. Speech end on band-limited audio minus clean: ` +
    `mean ${mean.toFixed(1)} ms, p50 ${percentile(shifts, 50)} ms, p5 ${percentile(shifts, 5)} ms, ` +
    `p95 ${percentile(shifts, 95)} ms; ${shifts.filter((s) => s < 0).length} lines end earlier, ` +
    `${shifts.filter((s) => s > 0).length} later.`,
);
console.log(
  `\nsherpa rule2=${args.rule2}s, audio-time endpointing p50/p95 (ms), against each ground truth:`,
);
console.log('variant    | vs clean truth | vs band truth | early splits');
for (const v of ['clean', 'band-only', 'degraded'] as const) {
  const a = summarizeScores(scores[v].vsClean);
  const b = summarizeScores(scores[v].vsBand);
  console.log(
    `${v.padEnd(10)} | ${String(a.p50).padStart(5)} / ${String(a.p95).padEnd(6)} | ` +
      `${String(b.p50).padStart(5)} / ${String(b.p95).padEnd(5)} | ${a.earlySplits}`,
  );
}
