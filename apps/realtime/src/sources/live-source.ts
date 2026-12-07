import { LIVE_AUDIO, type Speaker, type Speed } from '@cue/shared';
import type { Clock, TimerHandle } from '../clock';
import type { CallSource, CallSourceCapabilities, SourceEvent } from './call-source';
import type { SttProvider, SttResult, SttStream } from './stt/provider';

const BYTES_PER_MS = (LIVE_AUDIO.sampleRate * 2) / 1000; // 16-bit mono: 32 bytes per ms
const POSITION_EVERY_MS = 1000;
/** After the speech-to-text stream fails, reopen it once after this long. */
export const LIVE_RETRY_AFTER_MS = 1000;
/** At most one automatic reopen per this window; a second failure pauses the session. */
export const LIVE_RETRY_WINDOW_MS = 30_000;
/** More than this queued on the way to the provider (2 s of audio) is reported. */
export const LIVE_BACKLOG_WARN_BYTES = LIVE_AUDIO.sampleRate * 2 * 2;
/** Arrival times kept for mapping speech end to the server clock (audio is never kept). */
const ARRIVALS_KEEP_MS = 120_000;
/**
 * Loudness onset, a secondary speech-start estimate for diagnostics only: the
 * first frame louder than ONSET_DB after a turn boundary (a speaker switch or a
 * final), or after at least ONSET_SILENCE_MS of frames quieter than SILENCE_DB.
 * Computed per frame and thrown away. The primary speech start is the
 * provider's first-word time (providerStartAt): in the smoke test the room never
 * stayed below SILENCE_DB between close turns, so a silence-only rule went stale.
 */
export const ONSET_DB = -40;
export const SILENCE_DB = -45;
export const ONSET_SILENCE_MS = 300;

/**
 * Timing for one live final. Numbers and labels only: never audio, never text
 * (the text is saved as an utterance; this goes to the results file).
 *
 * `speechEndedAt` is when the audio at the provider's reported end of speech
 * (Deepgram: the last word's end) reached this server: the arrival time of the
 * 20 ms frame containing it, minus the rest of that frame. `finalAt` is when the
 * final arrived (what `utterance_end_at` records). Browser capture and the
 * upload to this server come before `speechEndedAt` and are not included.
 */
export interface LiveFinalMeasurement {
  key: string;
  speaker: Speaker;
  via: string | null;
  /** Session timeline (ms of audio received), as saved on the utterance. */
  startMs: number;
  endMs: number;
  speechEndedAt: number | null;
  finalAt: number;
  endpointingMs: number | null;
  /** Bytes queued on the way to the provider when the final arrived. */
  providerBacklogBytes: number | null;
  /**
   * Diagnostics for the smoke test (numbers only):
   * - firstInterimAt: when this turn's first interim arrived (the rep-cancel
   *   timer counts from about then);
   * - providerStartAt: when the audio at the provider's first-word start
   *   arrived. The PRIMARY speech start; firstWordToInterimMs = firstInterimAt - providerStartAt;
   * - onsetAt: the loudness onset since the last turn boundary (secondary, see
   *   ONSET_DB); onsetToInterimMs = firstInterimAt - onsetAt;
   * - endedBy: 'endpointing' (speech_final / utterance_end), 'key_press' (the
   *   provider's answer to the Finalize a speaker switch sends) or 'other'
   *   (e.g. the stream closing on pause). Summaries report the first two separately;
   * - switchToFinalMs: for the first final after a speaker switch made mid-turn,
   *   the time from the switch to this final (with via 'finalize' if the
   *   provider answered the flush).
   */
  firstInterimAt: number | null;
  providerStartAt: number | null;
  firstWordToInterimMs: number | null;
  onsetAt: number | null;
  onsetToInterimMs: number | null;
  endedBy: LiveTurnEnd;
  switchToFinalMs: number | null;
}

export type LiveTurnEnd = 'endpointing' | 'key_press' | 'other';

/** Which bucket a final belongs to, from what the provider says ended it. */
export function liveTurnEnd(via: string | null | undefined): LiveTurnEnd {
  if (via === 'speech_final' || via === 'utterance_end') return 'endpointing';
  if (via === 'finalize') return 'key_press'; // flush() is only called by setSpeaker
  return 'other';
}

export interface LiveSourceOptions {
  provider: SttProvider;
  clock: Clock;
  /** For provider logs only (no audio, no text). */
  label: string;
  /** Resume: where the session's timeline is (ms of audio already received). */
  startPositionMs?: number;
  speaker?: Speaker;
  onMeasurement?: (m: LiveFinalMeasurement) => void;
  /** Called once each time the provider backlog goes over LIVE_BACKLOG_WARN_BYTES. */
  onBacklog?: (bytes: number) => void;
}

/** One provider stream; its times are ms of audio since its first frame. */
interface StreamCtx {
  stream: SttStream | null;
  /** Session ms of this stream's first audio (set when it opens). */
  baseMs: number;
  turnKey: string | null;
  turnSpeaker: Speaker | null;
  turnStartMs: number | null;
  turnFirstInterimAt: number | null;
  turnOnsetAt: number | null;
}

interface Arrival {
  startMs: number;
  endMs: number;
  at: number;
}

/**
 * The person's own microphone, streamed by the browser (16 kHz PCM16 frames)
 * and passed straight to a speech-to-text provider. Emits interims and finals
 * like TranscriptSource does. LOCAL ONLY (CUE_LIVE_MIC, refused in production).
 *
 * - Audio is forwarded and dropped: nothing here stores, copies or logs it.
 * - The timeline is ms of audio actually sent to the provider, so it stays
 *   continuous across pauses, reconnects and resumes.
 * - One mic, two roles: setSpeaker() marks the switch at the current audio
 *   position and flushes the provider, so the turn in progress ends under the
 *   old role. A final belongs to the role active where its speech started.
 * - Pause closes the provider stream (its last final still arrives); resume
 *   opens a new one. A failed stream is reopened once; a second failure within
 *   LIVE_RETRY_WINDOW_MS emits a retryable error and stops.
 */
export class LiveSource implements CallSource {
  readonly kind = 'live' as const;
  readonly durationMs = null;
  readonly capabilities: CallSourceCapabilities = { seek: false, speeds: ['1x'] };
  readonly speed: Speed = '1x';

  private readonly listeners = new Set<(e: SourceEvent) => void>();
  private readonly arrivals: Arrival[] = [];
  private readonly switches: { atMs: number; speaker: Speaker }[] = [];
  private readonly measurements = new Map<string, LiveFinalMeasurement>();
  private readonly closing = new Set<Promise<void>>();
  private readonly initialSpeaker: Speaker;
  private readonly keyPrefix: string;
  private current: StreamCtx | null = null;
  private position: number;
  private lastPositionEmit: number;
  private wantsAudio = false;
  private closed = false;
  private turnCounter = 0;
  private lastRetryAt: number | null = null;
  private retryTimer: TimerHandle | null = null;
  private backlogged = false;
  private droppedBytes = 0;
  private speakerNow: Speaker;
  private quietMs = ONSET_SILENCE_MS;
  private lastOnsetAt: number | null = null;
  /** Set at a turn boundary; stays set (whatever the noise floor) until a loud frame. */
  private onsetArmed = true;
  /** Server time of a speaker switch made while a turn was in progress, until its final. */
  private switchedMidTurnAt: number | null = null;

  constructor(private readonly opts: LiveSourceOptions) {
    this.position = opts.startPositionMs ?? 0;
    this.lastPositionEmit = this.position;
    this.initialSpeaker = opts.speaker ?? 'rep';
    this.speakerNow = this.initialSpeaker;
    this.keyPrefix = `live-${String(Math.round(this.position))}`;
  }

  get positionMs(): number {
    return this.position;
  }
  get playing(): boolean {
    return this.wantsAudio;
  }
  get speaker(): Speaker {
    return this.speakerNow;
  }
  /** Audio received while no stream was open (paused, opening, reconnecting), in ms. */
  get droppedMs(): number {
    return this.droppedBytes / BYTES_PER_MS;
  }

  on(listener: (e: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(fromMs: number, _speed: Speed): void {
    this.position = Math.max(this.position, fromMs);
    this.lastPositionEmit = this.position;
    this.resume();
  }

  resume(): void {
    if (this.closed || this.wantsAudio) return;
    this.wantsAudio = true;
    this.open();
  }

  pause(): void {
    if (!this.wantsAudio) return;
    this.wantsAudio = false;
    this.clearRetry();
    this.closeCurrent();
    this.emit({ type: 'position', positionMs: this.position });
  }

  /** Live audio can't seek; the timeline only moves forward. */
  seek(_toMs: number): void {
    this.emit({ type: 'position', positionMs: this.position });
  }

  setSpeed(_speed: Speed): void {
    // Real time only.
  }

  /** The person now speaks as `speaker`. Returns false if nothing changed. */
  setSpeaker(speaker: Speaker): boolean {
    if (speaker === this.speakerNow) return false;
    this.switches.push({ atMs: this.position, speaker });
    this.speakerNow = speaker;
    if (this.current?.turnKey) this.switchedMidTurnAt = this.opts.clock.now();
    this.resetOnset(); // a turn boundary: the next loud frame starts the new role's speech
    this.current?.stream?.flush?.();
    return true;
  }

  /** One frame of 16 kHz mono PCM16 from the browser. Forwarded, never kept. */
  pushAudio(pcm: Uint8Array): void {
    const stream = this.current?.stream;
    if (!this.wantsAudio || !stream) {
      this.droppedBytes += pcm.byteLength;
      return;
    }
    const ms = pcm.byteLength / BYTES_PER_MS;
    const now = this.opts.clock.now();
    this.arrivals.push({ startMs: this.position, endMs: this.position + ms, at: now });
    while (
      this.arrivals.length > 0 &&
      (this.arrivals[0]?.endMs ?? 0) < this.position - ARRIVALS_KEEP_MS
    ) {
      this.arrivals.shift();
    }
    this.trackOnset(pcm, ms, now);
    if (stream.pushPcm16) stream.pushPcm16(pcm);
    else stream.push(pcm16ToFloat(pcm));
    this.position += ms;
    if (this.position - this.lastPositionEmit >= POSITION_EVERY_MS) {
      this.lastPositionEmit = this.position;
      this.emit({ type: 'position', positionMs: this.position });
    }
    this.checkBacklog(stream);
  }

  /** The measurement for a final this source emitted (once), for the results file. */
  takeMeasurement(key: string): LiveFinalMeasurement | null {
    const m = this.measurements.get(key) ?? null;
    this.measurements.delete(key);
    return m;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wantsAudio = false;
    this.clearRetry();
    this.closeCurrent();
    while (this.closing.size > 0) await Promise.all([...this.closing]);
  }

  // ------------------------------------------------------------------ internals

  private emit(e: SourceEvent): void {
    for (const l of this.listeners) l(e);
  }

  private open(): void {
    const ctx: StreamCtx = {
      stream: null,
      baseMs: this.position,
      turnKey: null,
      turnSpeaker: null,
      turnStartMs: null,
      turnFirstInterimAt: null,
      turnOnsetAt: null,
    };
    this.current = ctx;
    this.opts.provider
      .open({
        sampleRate: LIVE_AUDIO.sampleRate,
        label: this.opts.label,
        onResult: (r) => {
          this.onResult(ctx, r);
        },
        onError: (err) => {
          this.onStreamError(ctx, err);
        },
      })
      .then((stream) => {
        if (this.current !== ctx || !this.wantsAudio) {
          this.track(stream.close());
          return;
        }
        ctx.stream = stream;
        ctx.baseMs = this.position; // the provider's 0 is the first frame from here
      })
      .catch((err: unknown) => {
        this.onStreamError(ctx, err instanceof Error ? err : new Error(String(err)));
      });
  }

  private closeCurrent(): void {
    const ctx = this.current;
    this.current = null;
    const stream = ctx?.stream;
    // Closing flushes the provider: its last final still arrives through ctx.
    if (stream) this.track(stream.close());
  }

  private track(p: Promise<void>): void {
    const tracked = p.catch(() => undefined).finally(() => this.closing.delete(tracked));
    this.closing.add(tracked);
  }

  private speakerAt(ms: number): Speaker {
    let s = this.initialSpeaker;
    for (const sw of this.switches) {
      if (sw.atMs <= ms) s = sw.speaker;
      else break;
    }
    return s;
  }

  /** When the audio at session position `ms` reached this server, or null if unknown. */
  private arrivedAt(ms: number): number | null {
    for (let i = this.arrivals.length - 1; i >= 0; i--) {
      const a = this.arrivals[i];
      if (a && a.startMs < ms && ms <= a.endMs) return Math.round(a.at - (a.endMs - ms));
      if (a && a.endMs < ms) return null;
    }
    return null;
  }

  private onResult(ctx: StreamCtx, r: SttResult): void {
    if (this.closed && this.listeners.size === 0) return;
    if (r.kind === 'interim') {
      if (ctx.turnKey === null) {
        ctx.turnKey = `${this.keyPrefix}-${String(this.turnCounter++)}`;
        ctx.turnSpeaker = this.speakerNow;
        ctx.turnStartMs = this.position;
        ctx.turnFirstInterimAt = this.opts.clock.now();
        ctx.turnOnsetAt = this.lastOnsetAt;
      }
      this.emit({
        type: 'interim',
        speaker: ctx.turnSpeaker ?? this.speakerNow,
        key: ctx.turnKey,
        text: r.text,
        startMs: Math.round(ctx.turnStartMs ?? this.position),
        endMs: Math.round(this.position),
      });
      return;
    }
    const key = ctx.turnKey ?? `${this.keyPrefix}-${String(this.turnCounter++)}`;
    const endMs = Math.round(
      Math.min(
        this.position,
        r.speechEndMs !== undefined ? ctx.baseMs + r.speechEndMs : this.position,
      ),
    );
    const startMs = Math.round(
      Math.min(
        endMs,
        r.startMs !== undefined ? ctx.baseMs + r.startMs : (ctx.turnStartMs ?? endMs),
      ),
    );
    const speaker =
      r.startMs !== undefined
        ? this.speakerAt(startMs)
        : (ctx.turnSpeaker ?? this.speakerAt(startMs));
    const firstInterimAt = ctx.turnFirstInterimAt;
    const onsetAt = ctx.turnOnsetAt;
    ctx.turnKey = null;
    ctx.turnSpeaker = null;
    ctx.turnStartMs = null;
    ctx.turnFirstInterimAt = null;
    ctx.turnOnsetAt = null;

    const finalAt = this.opts.clock.now();
    const speechEndedAt = r.speechEndMs !== undefined ? this.arrivedAt(endMs) : null;
    const switchedAt = this.switchedMidTurnAt;
    this.switchedMidTurnAt = null;
    // A turn boundary. After a mid-turn switch the switch already reset it, and
    // the new role may already be speaking: resetting again would lose that onset.
    if (switchedAt === null) this.resetOnset();
    const providerStartAt = r.startMs !== undefined ? this.arrivedAt(startMs + 1) : null;
    const m: LiveFinalMeasurement = {
      key,
      speaker,
      via: r.via ?? null,
      startMs,
      endMs,
      speechEndedAt,
      finalAt,
      endpointingMs: speechEndedAt === null ? null : finalAt - speechEndedAt,
      providerBacklogBytes: ctx.stream?.bufferedBytes?.() ?? null,
      firstInterimAt,
      providerStartAt,
      firstWordToInterimMs:
        firstInterimAt !== null && providerStartAt !== null
          ? firstInterimAt - providerStartAt
          : null,
      onsetAt,
      onsetToInterimMs:
        firstInterimAt !== null && onsetAt !== null ? firstInterimAt - onsetAt : null,
      endedBy: liveTurnEnd(r.via),
      switchToFinalMs: switchedAt === null ? null : finalAt - switchedAt,
    };
    this.measurements.set(key, m);
    this.opts.onMeasurement?.(m);
    this.emit({ type: 'final', speaker, key, text: r.text, startMs, endMs, confidence: null });
  }

  private onStreamError(ctx: StreamCtx, err: Error): void {
    if (this.current !== ctx) return; // an old stream (paused or replaced) failing while closing
    this.current = null;
    if (ctx.stream) this.track(ctx.stream.close());
    if (!this.wantsAudio || this.closed) return;
    const now = this.opts.clock.now();
    if (this.lastRetryAt === null || now - this.lastRetryAt >= LIVE_RETRY_WINDOW_MS) {
      this.lastRetryAt = now;
      this.retryTimer = this.opts.clock.setTimeout(() => {
        this.retryTimer = null;
        if (this.wantsAudio && !this.closed && !this.current) this.open();
      }, LIVE_RETRY_AFTER_MS);
      return;
    }
    this.wantsAudio = false;
    this.emit({
      type: 'error',
      code: 'source_unavailable',
      message: `Lost the speech-to-text connection (${err.message}). Press Resume to try again.`,
      retryable: true,
    });
  }

  /** Forget the last onset and take the next loud frame as a new one. */
  private resetOnset(): void {
    this.lastOnsetAt = null;
    this.onsetArmed = true;
  }

  /** Loudness onset per frame (diagnostics; the samples are not kept). */
  private trackOnset(pcm: Uint8Array, ms: number, arrivedAt: number): void {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const n = Math.floor(pcm.byteLength / 2);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = view.getInt16(i * 2, true) / 32768;
      sum += v * v;
    }
    const db = n > 0 && sum > 0 ? 10 * Math.log10(sum / n) : -100;
    if (db > ONSET_DB && (this.onsetArmed || this.quietMs >= ONSET_SILENCE_MS)) {
      this.lastOnsetAt = Math.round(arrivedAt - ms); // the frame's start
      this.onsetArmed = false;
    }
    this.quietMs = db < SILENCE_DB ? this.quietMs + ms : 0;
  }

  private clearRetry(): void {
    if (this.retryTimer) this.opts.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private checkBacklog(stream: SttStream): void {
    const bytes = stream.bufferedBytes?.();
    if (bytes === undefined) return;
    if (bytes > LIVE_BACKLOG_WARN_BYTES && !this.backlogged) {
      this.backlogged = true;
      this.opts.onBacklog?.(bytes);
    } else if (bytes <= LIVE_BACKLOG_WARN_BYTES / 2) {
      this.backlogged = false;
    }
  }
}

function pcm16ToFloat(pcm: Uint8Array): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out = new Float32Array(Math.floor(pcm.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}
