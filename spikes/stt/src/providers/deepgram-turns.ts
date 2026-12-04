import { z } from 'zod';
import type { SttResult } from '../../../../apps/realtime/src/sources/stt/provider';

// Third-party responses are validated (only the fields we use). Times are seconds of
// audio since the stream opened.
const WordSchema = z.object({ start: z.number(), end: z.number() });
export const ResultsSchema = z.object({
  type: z.literal('Results'),
  is_final: z.boolean().optional(),
  speech_final: z.boolean().optional(),
  /** Set on the result that answers a Finalize message. */
  from_finalize: z.boolean().optional(),
  channel: z.object({
    alternatives: z
      .array(z.object({ transcript: z.string(), words: z.array(WordSchema).optional() }))
      .min(1),
  }),
});
export const UtteranceEndSchema = z.object({
  type: z.literal('UtteranceEnd'),
  last_word_end: z.number().optional(),
});
export const ErrorSchema = z.object({
  type: z.literal('Error'),
  description: z.string().optional(),
  message: z.string().optional(),
});
export const MessageSchema = z.union([
  ResultsSchema,
  UtteranceEndSchema,
  ErrorSchema,
  z.object({ type: z.string() }).loose(), // Metadata, SpeechStarted, ...
]);
export type DeepgramMessage = z.infer<typeof MessageSchema>;

const toMs = (s: number) => Math.round(s * 1000);

/**
 * Turns Deepgram's stream of segments into our turns. is_final segments are
 * accumulated; the turn ends (our "final") on speech_final, on UtteranceEnd if
 * speech_final never came, on the answer to a Finalize (a speaker switch), or
 * when the stream closes. Each final carries where its speech started and
 * ended (first word start, last word end), as Deepgram reports them.
 */
export class DeepgramTurns {
  private text = '';
  private startMs: number | undefined;
  private speechEndMs: number | undefined;

  /** Handle one validated message; returns the results to emit, in order. */
  onMessage(m: DeepgramMessage): SttResult[] {
    const results = ResultsSchema.safeParse(m);
    if (results.success) return this.onResults(results.data);
    const end = UtteranceEndSchema.safeParse(m);
    if (end.success) {
      if (this.speechEndMs === undefined && end.data.last_word_end !== undefined) {
        this.speechEndMs = toMs(end.data.last_word_end);
      }
      return this.end('utterance_end');
    }
    return [];
  }

  /** End whatever is pending (stream closing). */
  end(via: string): SttResult[] {
    const text = this.text.trim();
    const out: SttResult[] = text
      ? [
          {
            kind: 'final',
            text,
            via,
            ...(this.startMs !== undefined ? { startMs: this.startMs } : {}),
            ...(this.speechEndMs !== undefined ? { speechEndMs: this.speechEndMs } : {}),
          },
        ]
      : [];
    this.text = '';
    this.startMs = undefined;
    this.speechEndMs = undefined;
    return out;
  }

  private onResults(r: z.infer<typeof ResultsSchema>): SttResult[] {
    const alt = r.channel.alternatives[0];
    const text = alt?.transcript.trim() ?? '';
    if (!r.is_final) {
      return text || this.text
        ? [{ kind: 'interim', text: this.text ? `${this.text} ${text}`.trim() : text }]
        : [];
    }
    if (text) {
      this.text = this.text ? `${this.text} ${text}` : text;
      const words = alt?.words ?? [];
      const first = words[0];
      const last = words[words.length - 1];
      if (first && this.startMs === undefined) this.startMs = toMs(first.start);
      if (last) this.speechEndMs = toMs(last.end);
    }
    if (r.from_finalize) return this.end('finalize');
    if (r.speech_final) return this.end('speech_final');
    return this.text ? [{ kind: 'interim', text: this.text }] : [];
  }
}
