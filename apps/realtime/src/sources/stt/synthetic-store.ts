import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type AudioVariant,
  type SyntheticAudioManifest,
  parseSyntheticManifest,
  syntheticCallDir,
} from './synthetic-audio';
import { type PcmAudio, decodeWav } from './wav';

export interface SyntheticCall {
  manifest: SyntheticAudioManifest;
  audio: PcmAudio;
  /** Absolute path of the WAV that will be streamed (checked by the cloud guard). */
  audioPath: string;
}

/**
 * The synthetic audio for a recording, or null if there is none (the recording
 * then replays from its transcript as usual). Throws if a manifest exists but
 * is invalid or belongs to a different recording: that's a corpus bug.
 */
export async function loadSyntheticCall(
  blobDir: string,
  recording: { id: string; datasetId: string; externalId: string },
  variant: AudioVariant,
): Promise<SyntheticCall | null> {
  let dir: string;
  try {
    dir = path.join(blobDir, syntheticCallDir(recording.datasetId, recording.externalId));
  } catch {
    return null; // ids that can't be a folder name have no synthetic audio
  }
  let json: string;
  try {
    json = await readFile(path.join(dir, 'manifest.json'), 'utf8');
  } catch {
    return null;
  }
  const manifest = parseSyntheticManifest(json);
  if (manifest.source.recordingId !== recording.id) {
    throw new Error(
      `synthetic manifest in ${dir} is for recording ${manifest.source.recordingId}, not ${recording.id}`,
    );
  }
  const audioPath = path.join(dir, manifest.variants[variant]);
  const audio = decodeWav(await readFile(audioPath));
  return { manifest, audio, audioPath };
}
