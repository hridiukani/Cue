import type { SttConfig } from '../../../../apps/realtime/src/config';
import type {
  CreateSttProvider,
  SttProvider,
} from '../../../../apps/realtime/src/sources/stt/provider';
import { createDeepgramProvider } from './deepgram';
import { createSherpaProvider } from './sherpa';

/** Loaded by apps/realtime (SessionManager) and the harness when CUE_STT_PROVIDER is on. */
export const createSttProvider: CreateSttProvider = (cfg: SttConfig): SttProvider => {
  if (cfg.provider === 'local') {
    return createSherpaProvider({
      modelsDir: cfg.local.modelsDir,
      rule2MinTrailingSilenceS: cfg.local.rule2MinTrailingSilenceS,
      // Decoding runs on the caller's event loop: 2 threads keep each decode short.
      numThreads: 2,
    });
  }
  if (!cfg.deepgram.apiKey) throw new Error('DEEPGRAM_API_KEY is not set');
  return createDeepgramProvider({
    apiKey: cfg.deepgram.apiKey,
    model: cfg.deepgram.model,
    endpointingMs: cfg.deepgram.endpointingMs,
  });
};
