import WebSocket from 'ws';
import { z } from 'zod';
import type { SttProvider, SttStream } from '../../../../apps/realtime/src/sources/stt/provider';
import { floatToInt16 } from '../../../../apps/realtime/src/sources/stt/wav';

const LISTEN_URL = 'wss://api.deepgram.com/v1/listen';
/** Deepgram closes a stream after ~10 s without audio; keep it open while paused. */
const KEEPALIVE_MS = 4000;
const CLOSE_TIMEOUT_MS = 8000;

// Third-party responses are validated (only the fields we use).
const ResultsSchema = z.object({
  type: z.literal('Results'),
  is_final: z.boolean().optional(),
  speech_final: z.boolean().optional(),
  channel: z.object({
    alternatives: z.array(z.object({ transcript: z.string() })).min(1),
  }),
});
const UtteranceEndSchema = z.object({ type: z.literal('UtteranceEnd') });
const ErrorSchema = z.object({
  type: z.literal('Error'),
  description: z.string().optional(),
  message: z.string().optional(),
});
const MessageSchema = z.union([
  ResultsSchema,
  UtteranceEndSchema,
  ErrorSchema,
  z.object({ type: z.string() }).loose(), // Metadata, SpeechStarted, ...
]);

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
 * Turn text: is_final segments are accumulated; the turn ends (our "final") on
 * speech_final, or on UtteranceEnd if speech_final never came.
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
        let turn = ''; // is_final segments of the current turn
        let opened = false;
        let closing = false;
        let lastAudioAt = Date.now();
        let keepalive: ReturnType<typeof setInterval> | null = null;
        let closedResolve: (() => void) | null = null;
        const closed = new Promise<void>((r) => (closedResolve = r));

        const endTurn = (via: string) => {
          const text = turn.trim();
          turn = '';
          if (text) onResult({ kind: 'final', text, via });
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
              ws.send(buf);
              lastAudioAt = Date.now();
              diag.sends++;
              diag.maxBufferedBytes = Math.max(diag.maxBufferedBytes, ws.bufferedAmount);
              if (ws.bufferedAmount > (sampleRate * 2) / 10) diag.backloggedSends++;
            },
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
          let parsed: z.infer<typeof MessageSchema>;
          try {
            parsed = MessageSchema.parse(JSON.parse(data.toString()));
          } catch (err) {
            onError(new Error(`${label}: unexpected Deepgram message (${String(err)})`));
            return;
          }
          const results = ResultsSchema.safeParse(parsed);
          if (results.success) {
            const r = results.data;
            const text = r.channel.alternatives[0]?.transcript.trim() ?? '';
            if (r.is_final) {
              if (text) turn = turn ? `${turn} ${text}` : text;
              if (r.speech_final) endTurn('speech_final');
              else if (turn) onResult({ kind: 'interim', text: turn });
            } else if (text || turn) {
              onResult({ kind: 'interim', text: turn ? `${turn} ${text}` : text });
            }
            return;
          }
          if (UtteranceEndSchema.safeParse(parsed).success) {
            endTurn('utterance_end');
            return;
          }
          const error = ErrorSchema.safeParse(parsed);
          if (error.success) {
            onError(
              new Error(
                `${label}: Deepgram error: ${error.data.description ?? error.data.message ?? 'unknown'}`,
              ),
            );
          }
        });

        ws.on('error', (err) => {
          if (!opened) reject(new Error(`${label}: could not connect to Deepgram: ${err.message}`));
          else onError(new Error(`${label}: Deepgram socket error: ${err.message}`));
        });

        ws.on('close', (code, reason) => {
          if (keepalive) clearInterval(keepalive);
          endTurn('flush'); // anything finalized but not yet ended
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
