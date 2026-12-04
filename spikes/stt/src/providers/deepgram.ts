import WebSocket from 'ws';
import type { SttProvider, SttStream } from '../../../../apps/realtime/src/sources/stt/provider';
import { floatToInt16 } from '../../../../apps/realtime/src/sources/stt/wav';
import { DeepgramTurns, ErrorSchema, MessageSchema, type DeepgramMessage } from './deepgram-turns';

const LISTEN_URL = 'wss://api.deepgram.com/v1/listen';
/** Deepgram closes a stream after ~10 s without audio; keep it open while paused. */
const KEEPALIVE_MS = 4000;
const CLOSE_TIMEOUT_MS = 8000;

export interface DeepgramOptions {
  apiKey: string;
  model: string;
  /** `endpointing`: ms of silence before Deepgram sets speech_final. */
  endpointingMs: number;
  /** `utterance_end_ms`: word-gap fallback when speech_final doesn't come (min 1000). */
  utteranceEndMs?: number;
}

/**
 * Deepgram live streaming (cloud). Only ever receives synthetic speech:
 * SttSource runs the cloud privacy guard before any stream opens.
 *
 * Turns (DeepgramTurns): is_final segments are accumulated; the turn ends (our
 * "final") on speech_final, on UtteranceEnd if speech_final never came, or on
 * the answer to flush() (Deepgram Finalize). Finals carry word timestamps.
 *
 * Also used by live microphone mode (CUE_LIVE_MIC), where the audio is the
 * person's own voice and arrives as PCM16 (pushPcm16). Audio is only forwarded:
 * never stored or logged.
 */
/**
 * Bytes queued in the socket but not yet sent, sampled after every send. A
 * growing backlog means the uplink can't keep up: audio reaches Deepgram late,
 * which inflates measured endpointing (and can starve a stream until Deepgram
 * times it out). The harness reports it so a contaminated run is visible.
 */
export interface DeepgramDiagnostics {
  maxBufferedBytes: number;
  /** Sends that found more than 100 ms of audio (3.2 kB) still queued. */
  backloggedSends: number;
  sends: number;
}

export function createDeepgramProvider(
  opts: DeepgramOptions,
): SttProvider & { diagnostics(): DeepgramDiagnostics } {
  const utteranceEndMs = opts.utteranceEndMs ?? 1000;
  const diag: DeepgramDiagnostics = { maxBufferedBytes: 0, backloggedSends: 0, sends: 0 };
  return {
    diagnostics: () => ({ ...diag }),
    name: `deepgram ${opts.model} (cloud)`,
    settings: `endpointing=${opts.endpointingMs}ms, utterance_end_ms=${utteranceEndMs}`,
    open: ({ sampleRate, label, onResult, onError }) =>
      new Promise<SttStream>((resolve, reject) => {
        const params = new URLSearchParams({
          model: opts.model,
          encoding: 'linear16',
          sample_rate: String(sampleRate),
          channels: '1',
          interim_results: 'true',
          endpointing: String(opts.endpointingMs),
          utterance_end_ms: String(utteranceEndMs),
          vad_events: 'true',
          punctuate: 'true',
          smart_format: 'false',
        });
        const ws = new WebSocket(`${LISTEN_URL}?${params.toString()}`, {
          headers: { Authorization: `Token ${opts.apiKey}` },
        });
        const turns = new DeepgramTurns();
        let opened = false;
        let closing = false;
        let lastAudioAt = Date.now();
        let keepalive: ReturnType<typeof setInterval> | null = null;
        let closedResolve: (() => void) | null = null;
        const closed = new Promise<void>((r) => (closedResolve = r));

        const emit = (results: ReturnType<DeepgramTurns['end']>) => {
          for (const r of results) onResult(r);
        };
        const sendAudio = (buf: Buffer | Uint8Array) => {
          ws.send(buf);
          lastAudioAt = Date.now();
          diag.sends++;
          diag.maxBufferedBytes = Math.max(diag.maxBufferedBytes, ws.bufferedAmount);
          if (ws.bufferedAmount > (sampleRate * 2) / 10) diag.backloggedSends++;
        };

        ws.on('open', () => {
          opened = true;
          keepalive = setInterval(() => {
            if (Date.now() - lastAudioAt >= KEEPALIVE_MS && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'KeepAlive' }));
            }
          }, KEEPALIVE_MS);
          resolve({
            push: (samples) => {
              if (closing || ws.readyState !== WebSocket.OPEN) return;
              const buf = Buffer.alloc(samples.length * 2);
              for (let i = 0; i < samples.length; i++) {
                buf.writeInt16LE(floatToInt16(samples[i] ?? 0), i * 2);
              }
              sendAudio(buf);
            },
            pushPcm16: (pcm) => {
              if (closing || ws.readyState !== WebSocket.OPEN) return;
              sendAudio(pcm);
            },
            flush: () => {
              if (!closing && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'Finalize' }));
              }
            },
            bufferedBytes: () => ws.bufferedAmount,
            close: async () => {
              if (!closing) {
                closing = true;
                if (ws.readyState === WebSocket.OPEN)
                  ws.send(JSON.stringify({ type: 'CloseStream' }));
                const timer = setTimeout(() => {
                  ws.terminate();
                }, CLOSE_TIMEOUT_MS);
                await closed;
                clearTimeout(timer);
              }
              await closed;
            },
          });
        });

        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          let parsed: DeepgramMessage;
          try {
            parsed = MessageSchema.parse(JSON.parse(data.toString()));
          } catch (err) {
            onError(new Error(`${label}: unexpected Deepgram message (${String(err)})`));
            return;
          }
          const error = ErrorSchema.safeParse(parsed);
          if (error.success) {
            onError(
              new Error(
                `${label}: Deepgram error: ${error.data.description ?? error.data.message ?? 'unknown'}`,
              ),
            );
            return;
          }
          emit(turns.onMessage(parsed));
        });

        ws.on('error', (err) => {
          if (!opened) reject(new Error(`${label}: could not connect to Deepgram: ${err.message}`));
          else onError(new Error(`${label}: Deepgram socket error: ${err.message}`));
        });

        ws.on('close', (code, reason) => {
          if (keepalive) clearInterval(keepalive);
          emit(turns.end('flush')); // anything finalized but not yet ended
          if (opened && !closing) {
            onError(
              new Error(`${label}: Deepgram closed the stream (${code} ${reason.toString()})`),
            );
          }
          if (!opened)
            reject(
              new Error(`${label}: Deepgram refused the stream (${code} ${reason.toString()})`),
            );
          closedResolve?.();
        });
      }),
  };
}
