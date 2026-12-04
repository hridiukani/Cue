import type { SttConfig } from '../../src/config';
import type { SttProvider, SttResult } from '../../src/sources/stt/provider';

/**
 * A fake speech-to-text provider module for the live microphone tests, loaded
 * by the server through STT_PROVIDER_MODULE exactly like the real one. No
 * network. The test drives results through `fakeLiveStt()`.
 */
export interface FakeLiveStream {
  bytes: number;
  frames: number;
  flushes: number;
  closed: boolean;
  emit(r: SttResult): void;
  fail(e: Error): void;
}

interface Registry {
  streams: FakeLiveStream[];
}

const KEY = '__cueFakeLiveStt';

/** Shared through globalThis: the server imports this file separately from the test. */
export function fakeLiveStt(): Registry {
  const g = globalThis as unknown as Record<string, Registry | undefined>;
  g[KEY] ??= { streams: [] };
  return g[KEY];
}

export function createSttProvider(_cfg: SttConfig): SttProvider {
  return {
    name: 'fake-live (test)',
    settings: 'endpointing=300ms',
    open: ({ onResult, onError }) => {
      const s: FakeLiveStream = {
        bytes: 0,
        frames: 0,
        flushes: 0,
        closed: false,
        emit: onResult,
        fail: onError,
      };
      fakeLiveStt().streams.push(s);
      return Promise.resolve({
        push: () => {
          throw new Error('live audio must use pushPcm16');
        },
        pushPcm16: (pcm: Uint8Array) => {
          s.bytes += pcm.byteLength;
          s.frames++;
        },
        flush: () => {
          s.flushes++;
        },
        bufferedBytes: () => 0,
        close: () => {
          s.closed = true;
          return Promise.resolve();
        },
      });
    },
  };
}
