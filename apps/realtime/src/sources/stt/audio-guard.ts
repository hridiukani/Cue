import path from 'node:path';
import { SYNTHETIC_DIR, type SyntheticAudioManifest } from './synthetic-audio';

/**
 * Hard rule: no real call audio is sent to a third-party speech-to-text
 * service. liva-ai/real-sales has no stated license and contains real
 * people's voices, so it is never sent anywhere; a local model may process it.
 *
 * A cloud provider may only receive audio that is (all of):
 * - stored under the blob store's `synthetic/` folder,
 * - described by a manifest that says it is synthetic,
 * - generated from a dataset with an allowed license that isn't local-only.
 */
export const CLOUD_ALLOWED_LICENSES: readonly string[] = ['apache-2.0'];
export const LOCAL_ONLY_DATASET_IDS: readonly string[] = ['liva-ai/real-sales'];

export interface CloudAudioCandidate {
  /** Absolute path of the blob store directory. */
  blobDir: string;
  /** Absolute path of the audio file about to be streamed. */
  audioPath: string;
  /** The parsed manifest next to it, or null if there is none. */
  manifest: SyntheticAudioManifest | null;
}

/** Why this audio must not go to a cloud provider, or null if it may. */
export function cloudAudioViolation({
  blobDir,
  audioPath,
  manifest,
}: CloudAudioCandidate): string | null {
  const syntheticRoot = path.resolve(blobDir, SYNTHETIC_DIR);
  const rel = path.relative(syntheticRoot, path.resolve(audioPath));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return `refusing to send ${audioPath} to a cloud provider: it isn't under ${syntheticRoot}`;
  }
  if (!manifest) {
    return `refusing to send ${audioPath} to a cloud provider: no synthetic-audio manifest`;
  }
  // The schema already requires `synthetic: true`; re-check in case a caller built the object by hand.
  const marked: unknown = manifest.synthetic;
  if (marked !== true) {
    return `refusing to send ${audioPath} to a cloud provider: the manifest doesn't say it is synthetic`;
  }
  const { datasetId, license } = manifest.source;
  if (LOCAL_ONLY_DATASET_IDS.includes(datasetId)) {
    return `refusing to send audio derived from ${datasetId} to a cloud provider: that dataset is local-only`;
  }
  if (!CLOUD_ALLOWED_LICENSES.includes(license)) {
    return `refusing to send audio derived from ${datasetId} (license ${license}) to a cloud provider: allowed licenses are ${CLOUD_ALLOWED_LICENSES.join(', ')}`;
  }
  return null;
}
