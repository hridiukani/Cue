import { pathToFileURL } from 'node:url';
import type { SttConfig } from '../../config';

/**
 * A streaming speech-to-text provider, one stream per audio channel.
 * Implementations live in spikes/stt/src/providers (outside the pnpm
 * workspace, so their native and vendor dependencies never reach the
 * deployed build) and are loaded only when CUE_STT_PROVIDER is on.
 */
export type SttResult =
  /** The words heard so far in the current turn (replaces the previous interim). */
  | { kind: 'interim'; text: string }
  /** The provider decided the turn ended (its endpoint), with the turn's full text. */
  | {
      kind: 'final';
      text: string;
      /** What ended the turn, for analysis, e.g. "speech_final", "utterance_end", "endpoint", "flush". */
      via?: string;
      /**
       * Where the turn's speech starts and ends, in ms of audio since the stream
       * opened, as the provider reports it (e.g. Deepgram word timestamps).
       * Optional: providers without timestamps leave them out.
       */
      startMs?: number;
      speechEndMs?: number;
    };

export interface SttStream {
  /** Mono float samples at the stream's sample rate, sent in real time. */
  push(samples: Float32Array): void;
  /** Optional: mono 16-bit little-endian PCM as received (live mic), without converting twice. */
  pushPcm16?(pcm: Uint8Array): void;
  /** Optional: end the current turn now (the provider emits its final), e.g. on a speaker switch. */
  flush?(): void;
  /** Optional: bytes queued on the way to the provider (a growing value means the uplink is behind). */
  bufferedBytes?(): number;
  /** Flush (the provider may emit a last final) and close. Resolves once nothing more will arrive. */
  close(): Promise<void>;
}

export interface SttProvider {
  /** e.g. "deepgram nova-3" or "sherpa-onnx zipformer en-2023-06-26 int8". */
  readonly name: string;
  /** The endpointing settings, for result labels, e.g. "endpointing=300ms". */
  readonly settings: string;
  open(opts: {
    sampleRate: number;
    /** For logs only, e.g. "modamart__2/prospect". */
    label: string;
    onResult: (r: SttResult) => void;
    onError: (e: Error) => void;
  }): Promise<SttStream>;
}

/** What spikes/stt/src/providers/index.ts exports. */
export type CreateSttProvider = (cfg: SttConfig) => SttProvider | Promise<SttProvider>;

/** Load the provider module named in the config (dynamic import, only when the flag is on). */
export async function loadSttProvider(cfg: SttConfig): Promise<SttProvider> {
  const mod: unknown = await import(pathToFileURL(cfg.providerModule).href);
  const create =
    typeof mod === 'object' && mod !== null && 'createSttProvider' in mod
      ? mod.createSttProvider
      : undefined;
  if (typeof create !== 'function') {
    throw new Error(`${cfg.providerModule} does not export createSttProvider()`);
  }
  const provider: unknown = await (create as CreateSttProvider)(cfg);
  if (
    typeof provider !== 'object' ||
    provider === null ||
    !('open' in provider) ||
    typeof provider.open !== 'function'
  ) {
    throw new Error(`createSttProvider() in ${cfg.providerModule} did not return a provider`);
  }
  return provider as SttProvider;
}
