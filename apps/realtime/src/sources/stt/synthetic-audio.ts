import path from 'node:path';
import { z } from 'zod';

/**
 * Synthetic call audio for the speech-to-text spike: text-to-speech of a
 * licensed transcript, never a real recording. Each call has a manifest that
 * says so, names the source dataset and its license, and records where each
 * line's speech really starts and ends in the audio (the ground truth that
 * endpointing delay is measured against).
 *
 * Layout under the blob store directory:
 *   synthetic/<datasetId>/<externalId>/manifest.json
 *   synthetic/<datasetId>/<externalId>/clean.wav      (16 kHz, 2 channels: rep, prospect)
 *   synthetic/<datasetId>/<externalId>/degraded.wav   (same timeline, telephone band + noise)
 */

export const SYNTHETIC_DIR = 'synthetic';
export const SYNTHETIC_SAMPLE_RATE = 16_000;
/** Every result and doc built from this audio carries this label. */
export const SYNTHETIC_AUDIO_LABEL = 'synthetic speech (text-to-speech), not real-call audio';

export const AudioVariantSchema = z.enum(['clean', 'degraded']);
export type AudioVariant = z.infer<typeof AudioVariantSchema>;

const ms = z.number().int().nonnegative();

export const SyntheticUtteranceSchema = z
  .object({
    idx: z.number().int().nonnegative(),
    speaker: z.enum(['rep', 'prospect']),
    text: z.string().min(1),
    /** First and last voiced sample of the line in the audio (energy-trimmed), in ms. */
    speechStartMs: ms,
    speechEndMs: ms,
  })
  .refine((u) => u.speechEndMs > u.speechStartMs, { message: 'speech must end after it starts' });

export const SyntheticAudioManifestSchema = z
  .object({
    version: z.literal(1),
    /** Always true. Consumers refuse a manifest without it. */
    synthetic: z.literal(true),
    label: z.literal(SYNTHETIC_AUDIO_LABEL),
    source: z.object({
      datasetId: z.string().min(1),
      /** The dataset's license as stored in `datasets.license`. */
      license: z.string().min(1),
      externalId: z.string().min(1),
      recordingId: z.uuid(),
    }),
    tts: z.object({
      engine: z.string().min(1),
      voice: z.string().min(1),
      voiceLicense: z.string().min(1),
      speakerIds: z.object({ rep: z.number().int(), prospect: z.number().int() }),
    }),
    sampleRate: z.literal(SYNTHETIC_SAMPLE_RATE),
    channels: z.object({ rep: z.literal(0), prospect: z.literal(1) }),
    gapMs: ms,
    durationMs: ms,
    variants: z.object({ clean: z.literal('clean.wav'), degraded: z.literal('degraded.wav') }),
    degradation: z.object({
      description: z.string().min(1),
      snrDb: z.number(),
      seed: z.number().int(),
    }),
    utterances: z.array(SyntheticUtteranceSchema).min(1),
  })
  .superRefine((m, ctx) => {
    let prevEnd = -1;
    for (const [i, u] of m.utterances.entries()) {
      if (u.speechStartMs < prevEnd) {
        ctx.addIssue({ code: 'custom', path: ['utterances', i], message: 'lines overlap' });
      }
      if (u.speechEndMs > m.durationMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['utterances', i],
          message: 'line ends after the audio',
        });
      }
      prevEnd = u.speechEndMs;
    }
  });

export type SyntheticAudioManifest = z.infer<typeof SyntheticAudioManifestSchema>;
export type SyntheticUtterance = z.infer<typeof SyntheticUtteranceSchema>;

/** Folder of one call's synthetic audio, relative to the blob store directory. */
export function syntheticCallDir(datasetId: string, externalId: string): string {
  for (const part of [...datasetId.split('/'), externalId]) {
    if (part === '' || part === '.' || part === '..' || /[\\:]/.test(part)) {
      throw new Error(`unsafe path segment in ${datasetId}/${externalId}`);
    }
  }
  return path.posix.join(SYNTHETIC_DIR, datasetId, externalId);
}

/** Parse manifest JSON (file contents are untrusted input). */
export function parseSyntheticManifest(json: string): SyntheticAudioManifest {
  return SyntheticAudioManifestSchema.parse(JSON.parse(json));
}
