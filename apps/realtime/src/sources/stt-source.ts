import type { Speaker, Speed } from '@cue/shared';
import type { Clock, TimerHandle } from '../clock';
import type { CallSource, CallSourceCapabilities, SourceEvent } from './call-source';
import { cloudAudioViolation } from './stt/audio-guard';
import { EndpointMatcher, type FinalMatch } from './stt/endpointing';
import type { SttProvider, SttResult, SttStream } from './stt/provider';
import type { AudioVariant, SyntheticAudioManifest } from './stt/synthetic-audio';
import type { PcmAudio } from './stt/wav';

/** Audio is sent to the provider in 20 ms chunks, paced by the clock (real time). */
export const STT_CHUNK_MS = 20;
const POSITION_EVERY_MS = 1000;
const SPEAKERS: readonly Speaker[] = ['rep', 'prospect'];

/**
 * One final, measured. `speechEndedAt` is the server time the line's real
 * speech ended (from the manifest's ground truth, mapped to when that audio
 * was actually sent); `finalAt` is when the provider's final arrived, which is
 * what replay records as `utterance_end_at`. Endpointing delay = finalAt - speechEndedAt.
 * This lives only in the spike's results file, never in the database.
 */
export interface SttFinalMeasurement {
  speaker: Speaker;
  text: string;
  /** Audio position (ms) sent on this channel when the final arrived. */
  audioAtMs: number;
  finalAt: number;
  match: FinalMatch;
  /** Null for an early split (no line had ended yet). */
  speechEndedAt: number | null;
  endpointingMs: number | null;
  /** What ended the turn, as the provider reported it. */
  via: string | null;
  /** The manifest line this final closed (reference text for WER), if any. */
  line: { idx: number; text: string; speechEndMs: number } | null;
}

export interface SttSourceStats {
  provider: string;
  settings: string;
  variant: AudioVariant;
  chunksSent: number;
  /** How late each chunk was sent versus its real-time due time, ms (send-side jitter). */
  sendLatenessMs: number[];
  /** Lines per speaker that no final closed. */
  unclosed: Record<Speaker, number>;
}

export interface SttSourceOptions {
  manifest: SyntheticAudioManifest;
  audio: PcmAudio;
  variant: AudioVariant;
  provider: SttProvider;
  /** True for any provider that sends audio off this machine. */
  cloud: boolean;
  /** Blob store directory and the audio file's absolute path (checked by the cloud guard). */
  blobDir: string;
  audioPath: string;
  clock: Clock;
  onMeasurement?: (m: SttFinalMeasurement) => void;
}

interface Channel {
  speaker: Speaker;
  samples: Float32Array;
  stream: SttStream;
  matcher: EndpointMatcher;
  lines: SyntheticAudioManifest['utterances'];
  /** Next line whose speech end hasn't been sent yet. */
  nextEnd: number;
  /** Server time each line's speech end was sent (index = position in `lines`). */
  speechEndedAt: Map<number, number>;
  turn: number;
  turnStartMs: number | null;
}

/**
 * Plays a recording's synthetic audio to a streaming speech-to-text provider
 * in real time (one stream per speaker channel) and emits its interims and
 * finals, like TranscriptSource does from a transcript.
 *
 * - 1x only; no seeking inside a session (a backward seek starts a new one).
 * - Cloud providers only get audio the cloud guard allows (synthetic, licensed).
 */
export class SttSource implements CallSource {
  readonly kind = 'stt' as const;
  readonly capabilities: CallSourceCapabilities = { seek: false, speeds: ['1x'] };
  readonly durationMs: number;
  /** Speech-to-text runs in real time. */
  readonly speed: Speed = '1x';

  private readonly listeners = new Set<(e: SourceEvent) => void>();
  private readonly channels: Channel[];
  private readonly sampleRate: number;
  private readonly chunk: number;
  private readonly totalSamples: number;
  private cursor = 0; // next sample to send (same on every channel)
  private playFromSample = 0;
  private playFromWall = 0;
  private lastPositionMs = 0;
  private isPlaying = false;
  private ending = false;
  private closed = false;
  private timer: TimerHandle | null = null;
  private generation = 0;
  private readonly sendLateness: number[] = [];

  private constructor(
    private readonly opts: SttSourceOptions,
    streams: Map<Speaker, SttStream>,
  ) {
    const { manifest, audio } = opts;
    this.sampleRate = audio.sampleRate;
    this.chunk = Math.round((this.sampleRate * STT_CHUNK_MS) / 1000);
    this.durationMs = manifest.durationMs;
    this.channels = SPEAKERS.map((speaker) => {
      const samples = audio.channels[manifest.channels[speaker]];
      const stream = streams.get(speaker);
      if (!samples || !stream) throw new Error(`SttSource: no ${speaker} channel`);
      const lines = manifest.utterances.filter((u) => u.speaker === speaker);
      return {
        speaker,
        samples,
        stream,
        lines,
        matcher: new EndpointMatcher(lines),
        nextEnd: 0,
        speechEndedAt: new Map(),
        turn: 0,
        turnStartMs: null,
      };
    });
    this.totalSamples = Math.min(...this.channels.map((c) => c.samples.length));
  }

  /** Check the audio may go to this provider, open one stream per speaker, and build the source. */
  static async create(opts: SttSourceOptions): Promise<SttSource> {
    const { manifest, audio, provider } = opts;
    if (opts.cloud) {
      const violation = cloudAudioViolation({
        blobDir: opts.blobDir,
        audioPath: opts.audioPath,
        manifest,
      });
      if (violation) throw new Error(violation);
    }
    if (audio.sampleRate !== manifest.sampleRate) {
      throw new Error(
        `SttSource: audio is ${audio.sampleRate} Hz, manifest says ${manifest.sampleRate}`,
      );
    }
    // Results can arrive as soon as a stream opens; route them once the source exists.
    let source: SttSource | null = null;
    const pending: [Speaker, SttResult][] = [];
    const streams = new Map<Speaker, SttStream>();
    // Mutated by the onError callback (TypeScript can't see that through a plain `let`).
    const early: { failure: Error | null } = { failure: null };
    try {
      for (const speaker of SPEAKERS) {
        const stream = await provider.open({
          sampleRate: audio.sampleRate,
          label: `${manifest.source.externalId}/${speaker}`,
          onResult: (r) => {
            if (source) source.onResult(speaker, r);
            else pending.push([speaker, r]);
          },
          onError: (e) => {
            if (source) source.fail(e);
            else early.failure = e;
          },
        });
        streams.set(speaker, stream);
      }
    } catch (err) {
      await Promise.all([...streams.values()].map((s) => s.close().catch(() => undefined)));
      throw err;
    }
    source = new SttSource(opts, streams);
    const opened: SttSource = source;
    if (early.failure) opened.fail(early.failure);
    for (const [speaker, r] of pending) opened.onResult(speaker, r);
    return opened;
  }

  get positionMs(): number {
    return (this.cursor / this.sampleRate) * 1000;
  }
  get playing(): boolean {
    return this.isPlaying;
  }

  stats(): SttSourceStats {
    return {
      provider: this.opts.provider.name,
      settings: this.opts.provider.settings,
      variant: this.opts.variant,
      chunksSent: this.sendLateness.length,
      sendLatenessMs: [...this.sendLateness],
      unclosed: {
        rep: this.channels[0]?.matcher.unclosed ?? 0,
        prospect: this.channels[1]?.matcher.unclosed ?? 0,
      },
    };
  }

  on(listener: (e: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(fromMs: number, _speed: Speed): void {
    if (this.closed) return;
    const from = Math.max(0, Math.min(fromMs, this.durationMs));
    this.cursor = Math.min(
      this.totalSamples,
      Math.floor(((from / 1000) * this.sampleRate) / this.chunk) * this.chunk,
    );
    // Lines that ended before the start can't be measured: skip them in the matchers.
    for (const ch of this.channels) {
      while ((ch.lines[ch.nextEnd]?.speechEndMs ?? Infinity) <= this.positionMs) {
        ch.matcher.onFinal(ch.lines[ch.nextEnd]?.speechEndMs ?? 0);
        ch.nextEnd++;
      }
    }
    this.lastPositionMs = this.positionMs;
    this.isPlaying = true;
    this.anchor();
    this.schedule();
  }

  pause(): void {
    this.isPlaying = false;
    this.cancel();
  }

  resume(): void {
    if (this.closed || this.isPlaying || this.ending) return;
    this.isPlaying = true;
    this.anchor(); // paused time doesn't count
    this.schedule();
  }

  /** Not supported inside a session (capabilities.seek is false): report where we are. */
  seek(_toMs: number): void {
    this.emit({ type: 'position', positionMs: this.positionMs });
  }

  /** 1x only: speech-to-text runs in real time. */
  setSpeed(_speed: Speed): void {
    // ignored
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pause();
    await Promise.all(this.channels.map((c) => c.stream.close().catch(() => undefined)));
    this.listeners.clear();
  }

  // ------------------------------------------------------------------ internals

  private anchor(): void {
    this.playFromSample = this.cursor;
    this.playFromWall = this.opts.clock.now();
  }

  private cancel(): void {
    this.generation++;
    if (this.timer) this.opts.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (!this.isPlaying || this.closed) return;
    const nextEnd = this.cursor + this.chunk;
    const dueAt = this.playFromWall + ((nextEnd - this.playFromSample) / this.sampleRate) * 1000;
    const generation = this.generation;
    this.timer = this.opts.clock.setTimeout(
      () => {
        if (generation !== this.generation) return;
        this.timer = null;
        this.tick();
        this.schedule();
      },
      Math.max(0, dueAt - this.opts.clock.now()),
    );
  }

  /** Send every chunk that is due by now (catching up if the timer ran late). */
  private tick(): void {
    const now = this.opts.clock.now();
    while (this.isPlaying && this.cursor < this.totalSamples) {
      const a = this.cursor;
      const b = Math.min(a + this.chunk, this.totalSamples);
      // A chunk is due once all of its audio would have been spoken.
      const dueWall = this.playFromWall + ((b - this.playFromSample) / this.sampleRate) * 1000;
      if (now < dueWall) break;
      for (const ch of this.channels) {
        ch.stream.push(ch.samples.subarray(a, b));
        // Ground truth: a line whose speech ends inside this chunk ended (b - end) before now.
        while (ch.nextEnd < ch.lines.length) {
          const end = ((ch.lines[ch.nextEnd]?.speechEndMs ?? 0) / 1000) * this.sampleRate;
          if (end >= b) break;
          ch.speechEndedAt.set(ch.nextEnd, now - ((b - end) / this.sampleRate) * 1000);
          ch.nextEnd++;
        }
      }
      this.sendLateness.push(Math.max(0, now - dueWall));
      this.cursor = b;
    }
    if (this.positionMs - this.lastPositionMs >= POSITION_EVERY_MS) {
      this.lastPositionMs = this.positionMs;
      this.emit({ type: 'position', positionMs: this.positionMs });
    }
    if (this.cursor >= this.totalSamples) void this.finishAudio();
  }

  /** All audio sent: let the providers flush their last finals, then end. */
  private async finishAudio(): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    this.isPlaying = false;
    this.cancel();
    await Promise.all(this.channels.map((c) => c.stream.close().catch(() => undefined)));
    if (this.closed) return;
    this.emit({ type: 'position', positionMs: this.durationMs });
    this.emit({ type: 'ended' });
  }

  private onResult(speaker: Speaker, r: SttResult): void {
    const ch = this.channels.find((c) => c.speaker === speaker);
    if (!ch || this.closed) return;
    const text = r.text.trim();
    if (!text) return;
    const atMs = this.positionMs;
    ch.turnStartMs ??= atMs;
    const key = `${speaker}-stt-${ch.turn}`;
    if (r.kind === 'interim') {
      this.emit({ type: 'interim', speaker, key, text, startMs: ch.turnStartMs, endMs: atMs });
      return;
    }
    const finalAt = this.opts.clock.now();
    const match = ch.matcher.onFinal(atMs);
    const speechEndedAt =
      match.kind === 'line' ? (ch.speechEndedAt.get(match.lineIndex) ?? null) : null;
    const line = match.kind === 'line' ? ch.lines[match.lineIndex] : undefined;
    this.opts.onMeasurement?.({
      speaker,
      text,
      audioAtMs: atMs,
      finalAt,
      match,
      speechEndedAt,
      endpointingMs: speechEndedAt === null ? null : finalAt - speechEndedAt,
      via: r.via ?? null,
      line: line ? { idx: line.idx, text: line.text, speechEndMs: line.speechEndMs } : null,
    });
    this.emit({
      type: 'final',
      speaker,
      key,
      text,
      startMs: ch.turnStartMs,
      endMs: atMs,
      confidence: null,
    });
    ch.turn++;
    ch.turnStartMs = null;
  }

  private fail(e: Error): void {
    if (this.closed) return;
    this.pause();
    this.emit({ type: 'error', code: 'source_unavailable', message: e.message, retryable: false });
  }

  private emit(e: SourceEvent): void {
    for (const l of this.listeners) l(e);
  }
}
