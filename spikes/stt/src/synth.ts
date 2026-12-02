/**
 * Build the synthetic-speech corpus for the STT spike.
 *
 * Text-to-speech (Piper, local, via sherpa-onnx) of licensed transcripts from
 * the local database. Never real call audio. For each call it writes, under
 * <blob dir>/synthetic/<dataset>/<externalId>/:
 *   clean.wav     16 kHz, channel 0 = rep, channel 1 = prospect
 *   degraded.wav  same timeline: telephone band, 8 kHz mu-law, noise at --snr dB
 *   manifest.json what it is, where it came from, and where each line's speech
 *                 really starts and ends (the endpointing ground truth)
 *
 *   npm run synth -- [--dataset gwenshap/sales-transcripts] [--limit 20] [--snr 20] [--gap-ms 600]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import sherpa from 'sherpa-onnx-node';
import {
  CLOUD_ALLOWED_LICENSES,
  LOCAL_ONLY_DATASET_IDS,
} from '../../../apps/realtime/src/sources/stt/audio-guard';
import {
  DEGRADATION_DESCRIPTION,
  degradeTelephone,
  voicedSpan,
} from '../../../apps/realtime/src/sources/stt/signal';
import {
  SYNTHETIC_AUDIO_LABEL,
  SYNTHETIC_SAMPLE_RATE as SR,
  SyntheticAudioManifestSchema,
  type SyntheticUtterance,
  syntheticCallDir,
} from '../../../apps/realtime/src/sources/stt/synthetic-audio';
import { encodeWav } from '../../../apps/realtime/src/sources/stt/wav';
import { isLocalDatabase, loadSpikeConfig } from './config';

const TTS_VOICE = 'vits-piper-en_US-libritts_r-medium';
/** LibriTTS-R speaker ids; each call gets a pair, cycling, so results aren't tied to one voice. */
const VOICES = [10, 200, 55, 312, 128, 451, 640, 803];
const LEAD_IN_MS = 500;
const TAIL_MS = 3000;

const { values: args } = parseArgs({
  options: {
    dataset: { type: 'string', default: 'gwenshap/sales-transcripts' },
    limit: { type: 'string', default: '20' },
    snr: { type: 'string', default: '20' },
    'gap-ms': { type: 'string', default: '600' },
    seed: { type: 'string', default: '20261201' },
  },
});
const limit = Number(args.limit);
const snrDb = Number(args.snr);
const gapMs = Number(args['gap-ms']);
const baseSeed = Number(args.seed);

const cfg = loadSpikeConfig();
if (!isLocalDatabase(cfg.databaseUrl)) {
  throw new Error('The STT spike only reads the local docker database.');
}
const sql = postgres(cfg.databaseUrl, { max: 1, onnotice: () => undefined });

try {
  const [dataset] = await sql<{ id: string; license: string }[]>`
    select id, license from datasets where id = ${args.dataset}`;
  if (!dataset) throw new Error(`dataset ${args.dataset} is not imported`);
  // Same rule as the cloud guard: only licensed, non-local-only transcripts become synthetic audio.
  if (
    LOCAL_ONLY_DATASET_IDS.includes(dataset.id) ||
    !CLOUD_ALLOWED_LICENSES.includes(dataset.license)
  ) {
    throw new Error(`refusing to synthesize ${dataset.id} (license ${dataset.license})`);
  }

  // A deterministic spread across the dataset (not just the first company alphabetically).
  const recordings = await sql<{ id: string; externalId: string }[]>`
    select id, external_id as "externalId" from recordings
    where dataset_id = ${dataset.id}
    order by md5(external_id) limit ${limit}`;

  const ttsDir = path.join(cfg.modelsDir, TTS_VOICE);
  const tts = new sherpa.OfflineTts({
    model: {
      vits: {
        model: path.join(ttsDir, 'en_US-libritts_r-medium.onnx'),
        tokens: path.join(ttsDir, 'tokens.txt'),
        dataDir: path.join(ttsDir, 'espeak-ng-data'),
      },
      numThreads: 4,
    },
  });

  let totalMs = 0;
  let totalLines = 0;
  let prospectLines = 0;
  for (const [k, rec] of recordings.entries()) {
    const t0 = Date.now();
    const rows = await sql<{ idx: number; speaker: 'rep' | 'prospect'; text: string }[]>`
      select idx, speaker, text from recording_utterances
      where recording_id = ${rec.id} order by idx`;
    const speakerIds = {
      rep: VOICES[(2 * k) % VOICES.length] ?? 0,
      prospect: VOICES[(2 * k + 1) % VOICES.length] ?? 1,
    };

    // Synthesize each line, then place it so its voiced start sits gapMs after the previous voiced end.
    const placed: { speaker: 'rep' | 'prospect'; at: number; clip: Float32Array }[] = [];
    const utterances: SyntheticUtterance[] = [];
    let prevEnd = Math.round((LEAD_IN_MS / 1000) * SR) - Math.round((gapMs / 1000) * SR);
    for (const row of rows) {
      if (!/[a-z0-9]/i.test(row.text)) continue;
      const audio = tts.generate({ text: row.text, sid: speakerIds[row.speaker], speed: 1.0 });
      const clip =
        audio.sampleRate === SR
          ? audio.samples
          : new sherpa.LinearResampler(audio.sampleRate, SR).flush(audio.samples);
      const span = voicedSpan(clip, SR);
      if (!span) {
        console.warn(`  ${rec.externalId} line ${row.idx}: TTS produced silence, skipped`);
        continue;
      }
      const at = Math.max(0, prevEnd + Math.round((gapMs / 1000) * SR) - span.start);
      placed.push({ speaker: row.speaker, at, clip });
      utterances.push({
        idx: row.idx,
        speaker: row.speaker,
        text: row.text,
        speechStartMs: Math.round(((at + span.start) / SR) * 1000),
        speechEndMs: Math.round(((at + span.end) / SR) * 1000),
      });
      prevEnd = at + span.end;
    }

    const frames = prevEnd + Math.round((TAIL_MS / 1000) * SR);
    const rep = new Float32Array(frames);
    const prospect = new Float32Array(frames);
    for (const p of placed) {
      const ch = p.speaker === 'rep' ? rep : prospect;
      for (let i = 0; i < p.clip.length && p.at + i < frames; i++) {
        ch[p.at + i] = (ch[p.at + i] ?? 0) + (p.clip[i] ?? 0);
      }
    }
    const seed = baseSeed + k * 2;
    const degraded = [
      degradeTelephone(rep, { sampleRate: SR, snrDb, seed }),
      degradeTelephone(prospect, { sampleRate: SR, snrDb, seed: seed + 1 }),
    ];

    const manifest = SyntheticAudioManifestSchema.parse({
      version: 1,
      synthetic: true,
      label: SYNTHETIC_AUDIO_LABEL,
      source: {
        datasetId: dataset.id,
        license: dataset.license,
        externalId: rec.externalId,
        recordingId: rec.id,
      },
      tts: {
        engine: `piper via sherpa-onnx-node ${sherpa.version}`,
        voice: 'en_US-libritts_r-medium',
        voiceLicense: 'CC BY 4.0 (LibriTTS-R)',
        speakerIds,
      },
      sampleRate: SR,
      channels: { rep: 0, prospect: 1 },
      gapMs,
      durationMs: Math.round((frames / SR) * 1000),
      variants: { clean: 'clean.wav', degraded: 'degraded.wav' },
      degradation: { description: DEGRADATION_DESCRIPTION, snrDb, seed },
      utterances,
    });

    const dir = path.join(cfg.blobDir, syntheticCallDir(dataset.id, rec.externalId));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'clean.wav'),
      encodeWav({ sampleRate: SR, channels: [rep, prospect] }),
    );
    writeFileSync(
      path.join(dir, 'degraded.wav'),
      encodeWav({ sampleRate: SR, channels: degraded }),
    );
    writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    totalMs += manifest.durationMs;
    totalLines += utterances.length;
    prospectLines += utterances.filter((u) => u.speaker === 'prospect').length;
    console.log(
      `${String(k + 1).padStart(2)}/${recordings.length} ${rec.externalId}: ${utterances.length} lines, ` +
        `${(manifest.durationMs / 1000).toFixed(0)} s audio, voices ${speakerIds.rep}/${speakerIds.prospect}, ` +
        `${((Date.now() - t0) / 1000).toFixed(1)} s`,
    );
  }
  console.log(
    `\n${SYNTHETIC_AUDIO_LABEL}: ${recordings.length} calls, ${totalLines} lines ` +
      `(${prospectLines} prospect), ${(totalMs / 60000).toFixed(1)} min per channel, ` +
      `clean + degraded (${snrDb} dB SNR) in ${path.join(cfg.blobDir, 'synthetic')}`,
  );
} finally {
  await sql.end();
}
