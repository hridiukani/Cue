import type { ServerMessageBody, SessionState, Speaker, Speed } from '@cue/shared';
import type { Clock, TimerHandle } from '../clock';
import type { CallSource, SourceEvent } from '../sources/call-source';
import { LiveSource } from '../sources/live-source';
import type { SuggestionEngine } from '../suggestions/engine';
import type { WindowUtterance } from '@cue/suggest';
import { BACKPRESSURE, shouldSend, slowClientAction } from './backpressure';

/** Where a session's messages go: one browser socket (or nothing while disconnected). */
export interface Sink {
  send(body: ServerMessageBody): void;
  bufferedBytes(): number;
  close(code: number, reason: string): void;
}

/** Persistence for one session, already scoped to its owner (see SessionManager). */
export interface SessionStore {
  append(u: {
    speaker: 'rep' | 'prospect';
    text: string;
    startedMs: number;
    endedMs: number;
    confidence: number | null;
  }): Promise<{ id: string } | null>;
  savePosition(positionMs: number): Promise<boolean>;
  end(status: 'ended' | 'failed', positionMs: number): Promise<boolean>;
}

interface SessionInfoBase {
  sessionId: string;
  /** The user's playbook for suggestions, if one was chosen. */
  playbookId: string | null;
  title: string;
}

export interface ReplayInfo extends SessionInfoBase {
  mode: 'replay';
  recordingId: string;
  durationMs: number;
  timing: 'real' | 'estimated';
}

/** A local live microphone session (CUE_LIVE_MIC): no recording, no duration. */
export interface LiveInfo extends SessionInfoBase {
  mode: 'live';
  /** Where the mic audio goes, shown to the person. */
  sttProvider: string;
}

export type SessionInfo = ReplayInfo | LiveInfo;

type FinalEvent = Extract<SourceEvent, { type: 'final' }>;

export interface SuggestionsInfo {
  available: boolean;
  model: string | null;
  playbook: string | null;
}

const NO_SUGGESTIONS: SuggestionsInfo = { available: false, model: null, playbook: null };
/** Conversation kept in memory for the prompt's sliding window (a little more than it needs). */
const HISTORY_KEEP = 50;
type PauseReason =
  | 'user'
  | 'client_slow'
  | 'persist_failed'
  | 'db_backlog'
  | 'disconnected'
  | 'shutdown'
  /** Live only: the speech-to-text stream failed (retryable; "Resume" clears it). */
  | 'source_error';

const MAX_QUEUE = 50;
const RESUME_QUEUE = 10;
const SAVE_POSITION_EVERY_MS = 5000;
const PERSIST_RETRY_DELAY_MS = 200;

/** Identity of an utterance on the timeline, used to never save the same final twice. */
export function utteranceSignature(u: {
  speaker: string;
  startMs: number;
  endMs: number;
  text: string;
}): string {
  return `${u.speaker}|${String(u.startMs)}|${String(u.endMs)}|${u.text}`;
}

/**
 * One replay session. Owns the source, the save queue and backpressure.
 *
 * Rules:
 * - SAVE BEFORE SEND: a final is sent to the browser only after it's saved.
 *   Utterances are append-only; a final already saved (by signature) is never
 *   saved again, which makes resume after a crash duplicate-free.
 * - The session never ends just because the socket dropped or the server is
 *   shutting down: it pauses and saves its position, so it can resume.
 */
export class ReplaySession {
  private sink: Sink | null = null;
  private readonly pauseReasons = new Set<PauseReason>();
  private readonly saved = new Set<string>();
  private readonly queue: FinalEvent[] = [];
  /** Server time each final was emitted: the replay's stand-in for utterance_end. */
  private readonly emittedAt = new WeakMap<FinalEvent, number>();
  private readonly history: WindowUtterance[] = [];
  private readonly engine: SuggestionEngine | null;
  private readonly suggestions: SuggestionsInfo;
  private draining: Promise<void> | null = null;
  private sourceEnded = false;
  private terminal: 'ended' | 'failed' | null = null;
  private lastPositionSaveAt = 0;
  private slowSince: number | null = null;
  private slowTimer: TimerHandle | null = null;
  private readonly unsubscribe: () => void;

  constructor(
    readonly info: SessionInfo,
    private readonly source: CallSource,
    private readonly store: SessionStore,
    private readonly clock: Clock,
    opts: {
      savedSignatures?: Iterable<string>;
      /** Saved conversation so far (resume), oldest first, for the suggestion window. */
      history?: readonly WindowUtterance[];
      onFinished?: (s: ReplaySession) => void;
      /** A final was saved (live mode records its timing in the results file). */
      onFinalSaved?: (e: FinalEvent, utteranceId: string) => void;
      /** Omit to run without suggestions. The create function gets a send function bound to this session. */
      suggestions?: {
        info: SuggestionsInfo;
        create: (send: (body: ServerMessageBody) => void) => SuggestionEngine;
      };
    } = {},
  ) {
    for (const s of opts.savedSignatures ?? []) this.saved.add(s);
    this.history.push(...(opts.history ?? []).slice(-HISTORY_KEEP));
    this.suggestions = opts.suggestions?.info ?? NO_SUGGESTIONS;
    this.engine =
      opts.suggestions?.create((body) => {
        this.sink?.send(body);
      }) ?? null;
    this.onFinished = opts.onFinished;
    this.onFinalSaved = opts.onFinalSaved;
    this.unsubscribe = source.on((e) => {
      this.onSourceEvent(e);
    });
  }

  private readonly onFinished: ((s: ReplaySession) => void) | undefined;
  private readonly onFinalSaved: ((e: FinalEvent, utteranceId: string) => void) | undefined;

  get id(): string {
    return this.info.sessionId;
  }
  get positionMs(): number {
    return this.source.positionMs;
  }
  get state(): SessionState {
    if (this.terminal) return this.terminal;
    return this.source.playing ? 'playing' : 'paused';
  }
  /** The live microphone source, or null for a replay. */
  get live(): LiveSource | null {
    return this.source instanceof LiveSource ? this.source : null;
  }

  /** Live only: one mic frame from the browser (dropped unless playing). */
  pushAudio(pcm: Uint8Array): void {
    if (this.terminal) return;
    this.live?.pushAudio(pcm);
  }

  /** Live only: the person now speaks as `speaker`; confirms it to the browser. */
  setSpeaker(speaker: Speaker): void {
    const live = this.live;
    if (!live || this.terminal) return;
    live.setSpeaker(speaker);
    this.sink?.send({ type: 'speaker', speaker: live.speaker });
  }

  /** A status message to the browser, if one is attached. */
  sendStatus(
    level: 'info' | 'warning' | 'error',
    code: 'audio_backlog' | 'suggestion_cap',
    message: string,
  ): void {
    this.sink?.send({ type: 'status', level, code, message, retryable: false });
  }

  /** What the browser is told about suggestions for this session. */
  get suggestionsInfo(): SuggestionsInfo {
    return this.suggestions;
  }

  /** The browser painted a completed suggestion (duration on its own clock). */
  async onSuggestionRendered(suggestionId: string, renderDelayMs: number): Promise<boolean> {
    return (await this.engine?.onRendered(suggestionId, renderDelayMs)) ?? false;
  }

  get capabilities() {
    return { seek: this.source.capabilities.seek, speeds: [...this.source.capabilities.speeds] };
  }

  /** Begin playback at `fromMs`. `paused` starts it paused (used for resume). */
  begin(fromMs: number, speed: Speed, paused: boolean): void {
    if (paused) this.pauseReasons.add('user');
    this.source.start(fromMs, speed);
    if (paused) this.source.pause();
  }

  attach(sink: Sink): void {
    this.sink = sink;
    this.pauseReasons.delete('disconnected');
  }

  /** Socket gone: pause and save where we are. The session stays live. */
  async detach(): Promise<void> {
    this.sink = null;
    this.stopSlowTimer();
    this.pauseFor('disconnected');
    await this.settle();
    await this.savePosition(true);
  }

  play(): void {
    if (this.terminal) return;
    this.pauseReasons.delete('user');
    this.pauseReasons.delete('source_error'); // live: "Resume" after the speech-to-text stream failed
    if (this.pauseReasons.delete('persist_failed')) void this.drain(); // "Retry"
    this.maybeResume();
    this.sendState();
  }

  pause(): void {
    this.pauseFor('user');
    void this.savePosition(true);
  }

  /** Forward seeks stay in this session (backward seeks start a new one: SessionManager). */
  seekForward(toMs: number): void {
    if (this.terminal) return;
    this.engine?.cancel('cancelled_stopped');
    this.source.seek(toMs);
    this.sendState();
    void this.savePosition(true);
  }

  setSpeed(speed: Speed): void {
    if (this.terminal) return;
    if (speed === 'instant') this.engine?.cancel('cancelled_stopped'); // no suggestions at instant
    this.source.setSpeed(speed);
    this.sendState();
  }

  /** Server shutdown: stop, finish saving, keep the session live for resume. */
  async suspend(): Promise<void> {
    this.pauseFor('shutdown');
    await this.settle();
    await this.savePosition(true);
    await this.engine?.close();
    this.stopSlowTimer();
    this.unsubscribe();
    await this.source.close();
  }

  /** End for good (reached the end, failed, or replaced by a backward seek). */
  async finish(status: 'ended' | 'failed', opts: { silent?: boolean } = {}): Promise<void> {
    if (this.terminal) return;
    // Silent = being replaced by a new session (backward seek): the browser
    // gets the new session's messages instead of a confusing "ended".
    if (opts.silent) this.sink = null;
    this.source.pause();
    await this.settle();
    await this.engine?.close();
    this.terminal = status;
    this.stopSlowTimer();
    this.unsubscribe();
    await this.source.close();
    await this.store.end(status, this.source.positionMs);
    this.sendState();
    this.onFinished?.(this);
  }

  sendState(): void {
    this.sink?.send({
      type: 'state',
      state: this.state,
      positionMs: Math.round(this.source.positionMs),
      speed: this.source.speed,
    });
  }

  // ------------------------------------------------------------------ internals

  private onSourceEvent(e: SourceEvent): void {
    switch (e.type) {
      case 'interim': {
        const sink = this.sink;
        // The rep taking the turn makes a suggestion moot; a short backchannel doesn't.
        // Judge the words and speaking time so far (positionMs is this interim's time).
        if (e.speaker === 'rep') {
          this.engine?.onRepSpeaking({
            text: e.text,
            durationMs: Math.max(0, this.source.positionMs - e.startMs),
          });
        }
        if (sink && shouldSend('interim', sink.bufferedBytes())) {
          sink.send({
            type: 'interim',
            speaker: e.speaker,
            key: e.key,
            text: e.text,
            startMs: e.startMs,
            endMs: e.endMs,
          });
        }
        this.checkSlowClient();
        return;
      }
      case 'final': {
        if (this.saved.has(utteranceSignature(e))) return; // already saved before a resume
        this.emittedAt.set(e, this.clock.now());
        this.queue.push(e);
        if (this.queue.length > MAX_QUEUE) this.pauseFor('db_backlog');
        void this.drain();
        return;
      }
      case 'position': {
        this.sendState();
        void this.savePosition(false);
        this.checkSlowClient();
        return;
      }
      case 'ended': {
        this.sourceEnded = true;
        void this.drain();
        return;
      }
      case 'error': {
        if (this.source.kind === 'live' && e.retryable) {
          // Live: pause and let the person retry. (Replay errors still end the session.)
          this.pauseFor('source_error');
          // The source already stopped itself, so pauseFor saw nothing playing: say so here.
          this.sendState();
          this.sink?.send({
            type: 'status',
            level: 'error',
            code: 'source_error',
            message: e.message,
            retryable: true,
          });
          return;
        }
        this.sink?.send({
          type: 'status',
          level: 'error',
          code: 'source_error',
          message: e.message,
          retryable: false,
        });
        void this.finish('failed');
        return;
      }
    }
  }

  /** Save queued finals one at a time, then send each. Single-flight. */
  private drain(): Promise<void> {
    this.draining ??= (async () => {
      try {
        while (this.queue.length > 0 && !this.pauseReasons.has('persist_failed')) {
          const head = this.queue[0];
          if (!head) break;
          const saved = await this.persistWithRetry(head);
          if (!saved) {
            this.pauseFor('persist_failed');
            this.sink?.send({
              type: 'status',
              level: 'error',
              code: 'persist_failed',
              message: 'Could not save the transcript. Playback is paused; press play to retry.',
              retryable: true,
            });
            break;
          }
          this.queue.shift();
          this.saved.add(utteranceSignature(head));
          this.sink?.send({
            type: 'final',
            utteranceId: saved.id,
            speaker: head.speaker,
            key: head.key,
            text: head.text,
            startMs: head.startMs,
            endMs: head.endMs,
          });
          this.afterFinalSent(head, saved.id);
          this.onFinalSaved?.(head, saved.id);
          await this.store.savePosition(this.safePosition());
          this.lastPositionSaveAt = this.clock.now();
          if (this.queue.length <= RESUME_QUEUE && this.pauseReasons.delete('db_backlog')) {
            this.maybeResume();
          }
        }
      } finally {
        this.draining = null;
      }
      if (this.sourceEnded && this.queue.length === 0 && !this.terminal) await this.finish('ended');
    })();
    return this.draining;
  }

  /** Saved and sent: add to the conversation and let the suggestion engine react. */
  private afterFinalSent(e: FinalEvent, utteranceId: string): void {
    this.history.push({ speaker: e.speaker, text: e.text });
    if (this.history.length > HISTORY_KEEP)
      this.history.splice(0, this.history.length - HISTORY_KEEP);
    if (!this.engine) return;
    if (e.speaker === 'rep') {
      this.engine.onRepSpeaking({ text: e.text, durationMs: e.endMs - e.startMs });
    } else if (this.source.playing) {
      // Only while playing: a final drained after a pause shouldn't start a suggestion.
      this.engine.onProspectFinal({
        utteranceId,
        emittedAt: this.emittedAt.get(e) ?? this.clock.now(),
        history: this.history,
        speed: this.source.speed,
      });
    }
  }

  private async persistWithRetry(e: FinalEvent): Promise<{ id: string } | null> {
    const row = {
      speaker: e.speaker,
      text: e.text,
      startedMs: e.startMs,
      endedMs: e.endMs,
      confidence: e.confidence,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const saved = await this.store.append(row);
        if (saved) return saved;
        return null; // session no longer live or not ours: retrying won't help
      } catch {
        if (attempt === 0)
          await new Promise<void>((r) => this.clock.setTimeout(r, PERSIST_RETRY_DELAY_MS));
      }
    }
    return null;
  }

  /** Wait for in-flight saves to finish. */
  private async settle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async savePosition(force: boolean): Promise<void> {
    if (this.terminal) return;
    const now = this.clock.now();
    if (!force && now - this.lastPositionSaveAt < SAVE_POSITION_EVERY_MS) return;
    this.lastPositionSaveAt = now;
    try {
      await this.store.savePosition(this.safePosition());
    } catch {
      // Best effort; the next save or the next final will try again.
    }
  }

  /**
   * The position it's safe to resume from. Never past a final that isn't saved
   * yet: at instant speed the source runs ahead of the save queue, and resuming
   * past an unsaved final would lose it. (Resume is inclusive and skips finals
   * already saved, so saving an earlier position never duplicates anything.)
   */
  private safePosition(): number {
    const firstUnsaved = this.queue[0];
    const pos = this.source.positionMs;
    return firstUnsaved ? Math.min(pos, firstUnsaved.endMs) : pos;
  }

  private pauseFor(reason: PauseReason): void {
    const wasPlaying = this.source.playing;
    this.pauseReasons.add(reason);
    // Any pause (user, slow client, disconnect, shutdown…) stops the conversation,
    // so a suggestion in flight would arrive out of context: cancel it.
    this.engine?.cancel('cancelled_stopped');
    this.source.pause();
    if (wasPlaying) this.sendState();
  }

  private maybeResume(): void {
    if (this.terminal || this.sourceEnded || this.pauseReasons.size > 0) return;
    this.source.resume();
  }

  private checkSlowClient(): void {
    const sink = this.sink;
    if (!sink) return;
    const now = this.clock.now();
    const action = slowClientAction(
      sink.bufferedBytes(),
      this.pauseReasons.has('client_slow'),
      this.slowSince,
      now,
    );
    if (action === 'pause' && !this.pauseReasons.has('client_slow')) {
      this.slowSince = now;
      this.pauseFor('client_slow');
      sink.send({
        type: 'status',
        level: 'warning',
        code: 'client_slow',
        message: 'Your connection is falling behind; playback paused until it catches up.',
        retryable: false,
      });
      this.slowTimer = this.clock.setTimeout(() => {
        this.slowTimer = null;
        this.checkSlowClient();
      }, BACKPRESSURE.pollMs);
    } else if (action === 'pause') {
      this.slowTimer = this.clock.setTimeout(() => {
        this.slowTimer = null;
        this.checkSlowClient();
      }, BACKPRESSURE.pollMs);
    } else if (action === 'recovered') {
      this.slowSince = null;
      this.pauseReasons.delete('client_slow');
      this.maybeResume();
      this.sendState();
    } else if (action === 'close') {
      this.stopSlowTimer();
      sink.close(4429, 'client too slow');
    }
  }

  private stopSlowTimer(): void {
    if (this.slowTimer) this.clock.clearTimeout(this.slowTimer);
    this.slowTimer = null;
  }
}
