/**
 * Real-time endpointing harness for the STT spike. SYNTHETIC SPEECH ONLY.
 *
 * Plays each synthetic call through apps/realtime's SttSource (the same class
 * the server uses, including the cloud privacy guard) on the real clock, at
 * 1x, and records for every final: when the line's speech really ended
 * (speechEndedAt) and when the provider's final arrived (finalAt). The gap is
 * the wall-clock endpointing delay, which replays leave out.
 *
 *   npm run harness -- --provider local --setting 0.8 [--variant both] [--limit 20] [--concurrency 4]
 *   npm run harness -- --provider deepgram --setting 300 ...
 *
 * --setting: sherpa rule2MinTrailingSilence in seconds, or Deepgram endpointing in ms.
 * Writes <results>/harness-<provider>-<setting>-<time>.jsonl and .summary.json.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { realClock } from '../../../apps/realtime/src/clock';
import type { SttConfig } from '../../../apps/realtime/src/config';
import {
  SttSource,
  type SttFinalMeasurement,
  type SttSourceStats,
} from '../../../apps/realtime/src/sources/stt-source';
import {
  normalizedWordErrors,
  percentile,
  wordErrors,
} from '../../../apps/realtime/src/sources/stt/endpointing';
import {
  SYNTHETIC_AUDIO_LABEL,
  type AudioVariant,
  parseSyntheticManifest,
} from '../../../apps/realtime/src/sources/stt/synthetic-audio';
import { loadSyntheticCall } from '../../../apps/realtime/src/sources/stt/synthetic-store';
import { loadSpikeConfig } from './config';
import { createSttProvider } from './providers';

const { values: args } = parseArgs({
  options: {
    provider: { type: 'string' },
    setting: { type: 'string' },
    variant: { type: 'string', default: 'both' },
    limit: { type: 'string', default: '20' },
    concurrency: { type: 'string', default: '4' },
    dataset: { type: 'string', default: 'gwenshap/sales-transcripts' },
    tag: { type: 'string', default: '' },
  },
});
const providerName = args.provider;
if (providerName !== 'local' && providerName !== 'deepgram') {
  throw new Error('--provider must be local or deepgram');
}
const setting = Number(args.setting);
if (!Number.isFinite(setting) || setting <= 0) throw new Error('--setting is required');
const variants: AudioVariant[] =
  args.variant === 'both'
    ? ['clean', 'degraded']
    : [args.variant === 'degraded' ? 'degraded' : 'clean'];
const concurrency = Math.max(1, Number(args.concurrency));

const cfg = loadSpikeConfig();
if (providerName === 'deepgram' && !cfg.deepgramApiKey) {
  throw new Error('DEEPGRAM_API_KEY is not set (.env)');
}
const sttConfig = (variant: AudioVariant): SttConfig => ({
  provider: providerName,
  cloud: providerName !== 'local', // only local keeps audio on this machine
  variant,
  deepgram: {
    apiKey: cfg.deepgramApiKey,
    model: 'nova-3',
    endpointingMs: providerName === 'deepgram' ? setting : 300,
  },
  local: {
    rule2MinTrailingSilenceS: providerName === 'local' ? setting : 0.8,
    modelsDir: cfg.modelsDir,
  },
  blobDir: cfg.blobDir,
  resultsDir: cfg.resultsDir,
  providerModule: '',
});
const provider = createSttProvider(sttConfig('clean'));
const providerInstance = provider instanceof Promise ? await provider : provider;

const root = path.join(cfg.blobDir, 'synthetic', ...args.dataset.split('/'));
const callIds = readdirSync(root).sort().slice(0, Number(args.limit));
mkdirSync(cfg.resultsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const base = path.join(
  cfg.resultsDir,
  `harness-${providerName}-${setting}${args.tag ? `-${args.tag}` : ''}-${stamp}`,
);
const jsonl = `${base}.jsonl`;

interface Row extends SttFinalMeasurement {
  label: string;
  provider: string;
  settings: string;
  variant: AudioVariant;
  call: string;
}
interface Job {
  call: string;
  variant: AudioVariant;
}
interface JobResult extends Job {
  rows: Row[];
  stats: SttSourceStats;
  /** Reference lines per speaker (for channel-level WER). */
  reference: Record<'rep' | 'prospect', string>;
}

async function runJob({ call, variant }: Job): Promise<JobResult> {
  const manifestJson = readFileSync(path.join(root, call, 'manifest.json'), 'utf8');
  const m = parseSyntheticManifest(manifestJson);
  const loaded = await loadSyntheticCall(
    cfg.blobDir,
    { id: m.source.recordingId, datasetId: m.source.datasetId, externalId: m.source.externalId },
    variant,
  );
  if (!loaded) throw new Error(`${call}: no synthetic audio`);
  const rows: Row[] = [];
  const source = await SttSource.create({
    ...loaded,
    variant,
    provider: providerInstance,
    cloud: providerName !== 'local',
    blobDir: cfg.blobDir,
    clock: realClock,
    onMeasurement: (meas) => {
      const row: Row = {
        label: SYNTHETIC_AUDIO_LABEL,
        provider: providerInstance.name,
        settings: providerInstance.settings,
        variant,
        call,
        ...meas,
      };
      rows.push(row);
      appendFileSync(jsonl, `${JSON.stringify(row)}\n`);
    },
  });
  await new Promise<void>((resolve, reject) => {
    source.on((e) => {
      if (e.type === 'ended') resolve();
      if (e.type === 'error') reject(new Error(`${call}/${variant}: ${e.message}`));
    });
    source.start(0, '1x');
  });
  const stats = source.stats();
  await source.close();
  const reference = {
    rep: m.utterances
      .filter((u) => u.speaker === 'rep')
      .map((u) => u.text)
      .join(' '),
    prospect: m.utterances
      .filter((u) => u.speaker === 'prospect')
      .map((u) => u.text)
      .join(' '),
  };
  console.log(
    `  ${call} ${variant}: ${rows.length} finals, ${rows.filter((r) => r.match.kind === 'early').length} early, ` +
      `unclosed ${stats.unclosed.rep + stats.unclosed.prospect}`,
  );
  return { call, variant, rows, stats, reference };
}

// Run jobs with bounded concurrency, interleaving variants so both see the same conditions.
const jobs: Job[] = callIds.flatMap((call) => variants.map((variant) => ({ call, variant })));
const results: JobResult[] = [];
const failures: { call: string; variant: AudioVariant; error: string }[] = [];
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const started = Date.now();
console.log(
  `${SYNTHETIC_AUDIO_LABEL.toUpperCase()}\n${providerInstance.name}, ${providerInstance.settings}: ` +
    `${callIds.length} calls x ${variants.join('+')}, concurrency ${concurrency}, real time (1x)`,
);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      if (!job) continue;
      try {
        results.push(await runJob(job));
      } catch (err) {
        // One failed job (e.g. a dropped stream) is recorded, not fatal: it is left out of the stats.
        const error = err instanceof Error ? err.message : String(err);
        failures.push({ ...job, error });
        console.log(`  FAILED ${job.call} ${job.variant}: ${error}`);
      }
    }
  }),
);
loop.disable();

function summarizeVariant(variant: AudioVariant) {
  const rs = results.filter((r) => r.variant === variant);
  const rows = rs.flatMap((r) => r.rows);
  const measured = rows.filter((r) => r.endpointingMs !== null);
  const wall = measured.map((r) => r.endpointingMs ?? 0).sort((a, b) => a - b);
  const audio = measured.map((r) => r.audioAtMs - (r.line?.speechEndMs ?? 0)).sort((a, b) => a - b);
  let raw = { errors: 0, words: 0 };
  let norm = { errors: 0, words: 0 };
  for (const r of rs) {
    for (const speaker of ['rep', 'prospect'] as const) {
      const hyp = r.rows
        .filter((x) => x.speaker === speaker)
        .map((x) => x.text)
        .join(' ');
      const a = wordErrors(r.reference[speaker], hyp);
      const b = normalizedWordErrors(r.reference[speaker], hyp);
      raw = { errors: raw.errors + a.errors, words: raw.words + a.words };
      norm = { errors: norm.errors + b.errors, words: norm.words + b.words };
    }
  }
  const lateness = rs.flatMap((r) => r.stats.sendLatenessMs).sort((a, b) => a - b);
  const via: Record<string, number> = {};
  for (const r of rows) via[r.via ?? 'none'] = (via[r.via ?? 'none'] ?? 0) + 1;
  const totalLines = rs.reduce(
    (n, r) =>
      n +
      r.rows.filter((x) => x.match.kind === 'line').length +
      r.rows.reduce((k, x) => k + (x.match.kind === 'line' ? x.match.merged : 0), 0) +
      r.stats.unclosed.rep +
      r.stats.unclosed.prospect,
    0,
  );
  return {
    variant,
    calls: rs.length,
    lines: totalLines,
    measured: measured.length,
    wallEndpointingMs: {
      p50: percentile(wall, 50),
      p95: percentile(wall, 95),
      max: wall.at(-1) ?? null,
    },
    audioEndpointingMs: {
      p50: percentile(audio, 50),
      p95: percentile(audio, 95),
      max: audio.at(-1) ?? null,
    },
    earlySplits: rows.filter((r) => r.match.kind === 'early').length,
    merged: rows.reduce((k, x) => k + (x.match.kind === 'line' ? x.match.merged : 0), 0),
    missed: rs.reduce((n, r) => n + r.stats.unclosed.rep + r.stats.unclosed.prospect, 0),
    werRaw: raw.words ? raw.errors / raw.words : null,
    werNormalized: norm.words ? norm.errors / norm.words : null,
    sendLatenessMs: {
      p50: percentile(lateness, 50),
      p95: percentile(lateness, 95),
      max: lateness.at(-1) ?? null,
    },
    via,
  };
}

const summaries = variants.map(summarizeVariant);
// Paired comparison: lines measured in both variants.
let paired: { n: number; meanDiffMs: number; medianDiffMs: number | null } | null = null;
if (variants.length === 2) {
  const key = (r: Row) => `${r.call}|${r.speaker}|${r.line?.idx ?? -1}`;
  const clean = new Map(
    results
      .filter((r) => r.variant === 'clean')
      .flatMap((r) => r.rows)
      .filter((r) => r.endpointingMs !== null)
      .map((r) => [key(r), r.endpointingMs ?? 0]),
  );
  const diffs = results
    .filter((r) => r.variant === 'degraded')
    .flatMap((r) => r.rows)
    .filter((r) => r.endpointingMs !== null && clean.has(key(r)))
    .map((r) => (r.endpointingMs ?? 0) - (clean.get(key(r)) ?? 0))
    .sort((a, b) => a - b);
  paired = {
    n: diffs.length,
    meanDiffMs: diffs.reduce((a, b) => a + b, 0) / Math.max(1, diffs.length),
    medianDiffMs: percentile(diffs, 50),
  };
}

const summary = {
  label: SYNTHETIC_AUDIO_LABEL,
  provider: providerInstance.name,
  settings: providerInstance.settings,
  calls: callIds.length,
  concurrency,
  startedAt: new Date(started).toISOString(),
  durationS: Math.round((Date.now() - started) / 1000),
  eventLoopDelayMs: {
    p50: loop.percentile(50) / 1e6,
    p99: loop.percentile(99) / 1e6,
    max: loop.max / 1e6,
  },
  variants: summaries,
  failures,
  providerDiagnostics:
    'diagnostics' in providerInstance && typeof providerInstance.diagnostics === 'function'
      ? (providerInstance.diagnostics as () => unknown)()
      : null,
  pairedDegradedMinusClean: paired,
};
writeFileSync(`${base}.summary.json`, `${JSON.stringify(summary, null, 2)}\n`);

const f = (v: number | null) => (v === null ? '-' : String(Math.round(v)));
const pct = (v: number | null) => (v === null ? '-' : `${(100 * v).toFixed(1)}%`);
console.log(`\n${SYNTHETIC_AUDIO_LABEL.toUpperCase()}`);
console.log(`${summary.provider}, ${summary.settings}, ${summary.calls} calls, wall clock, 1x`);
console.log(
  'variant  | lines | measured | p50 | p95 | max | audio p50 | early | merged | missed | WER raw | WER norm | send late p95/max',
);
for (const s of summaries) {
  console.log(
    `${s.variant.padEnd(8)} | ${String(s.lines).padStart(5)} | ${String(s.measured).padStart(8)} | ` +
      `${f(s.wallEndpointingMs.p50)} | ${f(s.wallEndpointingMs.p95)} | ${f(s.wallEndpointingMs.max)} | ` +
      `${f(s.audioEndpointingMs.p50).padStart(9)} | ${String(s.earlySplits).padStart(5)} | ` +
      `${String(s.merged).padStart(6)} | ${String(s.missed).padStart(6)} | ${pct(s.werRaw).padStart(7)} | ` +
      `${pct(s.werNormalized).padStart(8)} | ${f(s.sendLatenessMs.p95)}/${f(s.sendLatenessMs.max)}`,
  );
  console.log(`         ended via: ${JSON.stringify(s.via)}`);
}
if (failures.length > 0) {
  console.log(`FAILED jobs (left out of the stats): ${failures.length}`);
}
if (summary.providerDiagnostics) {
  console.log(`provider diagnostics: ${JSON.stringify(summary.providerDiagnostics)}`);
}
if (paired) {
  console.log(
    `paired lines (degraded - clean): n=${paired.n}, mean ${paired.meanDiffMs.toFixed(0)} ms, median ${f(paired.medianDiffMs)} ms`,
  );
}
console.log(
  `event loop delay p99 ${summary.eventLoopDelayMs.p99.toFixed(1)} ms, max ${summary.eventLoopDelayMs.max.toFixed(1)} ms; ` +
    `${summary.durationS} s; ${path.basename(base)}.{jsonl,summary.json}`,
);
