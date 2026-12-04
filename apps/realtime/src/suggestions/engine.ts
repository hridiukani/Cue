import { randomUUID } from 'node:crypto';
import type {
  ServerMessageBody,
  Speed,
  SuggestionFailureReason,
  SuggestionSkipReason,
} from '@cue/shared';
import {
  buildSuggestionMessages,
  cleanSuggestion,
  DEFAULT_PROSPECT_TRIGGER,
  LlmError,
  type LlmClient,
  MAX_SUGGESTION_WORDS,
  modelRequestSettings,
  type PlaybookForPrompt,
  ProspectTrigger,
  type ProspectTriggerThresholds,
  SUGGESTION_SAMPLING,
  type WindowUtterance,
  wordCount,
} from '@cue/suggest';
import type { Clock, TimerHandle } from '../clock';
import {
  type BackchannelThresholds,
  type RepSpeech,
  repSpeechCancelsSuggestion,
} from './backchannel';

/** Persistence for this session's suggestions, already scoped to its owner. */
export interface SuggestionStore {
  create(s: {
    id: string;
    utteranceId: string;
    model: string;
    promptVersion: string;
    utteranceEndAt: Date;
    requestSentAt: Date;
  }): Promise<boolean>;
  finish(
    id: string,
    outcome:
      | { status: 'complete'; text: string; firstTokenAt: Date; lastTokenAt: Date }
      | {
          status: 'failed';
          reason: SuggestionFailureReason;
          text: string;
          firstTokenAt: Date | null;
        },
  ): Promise<boolean>;
  rendered(id: string, at: Date): Promise<boolean>;
  /** A prospect line that deliberately got no suggestion (status 'skipped'). */
  skip(s: {
    id: string;
    utteranceId: string;
    model: string;
    promptVersion: string;
    reason: SuggestionSkipReason;
    utteranceEndAt: Date;
  }): Promise<boolean>;
}

export interface SuggestionConfig {
  model: string;
  /** No first token by then (after the request is sent): drop it. Late is worse than none. */
  firstTokenTimeoutMs: number;
  /** Whole suggestion must finish by then. */
  totalTimeoutMs: number;
  maxTokens: number;
  temperature: number;
}

export const DEFAULT_SUGGESTION_CONFIG: Omit<SuggestionConfig, 'model'> = {
  firstTokenTimeoutMs: 1500,
  totalTimeoutMs: 5000,
  maxTokens: SUGGESTION_SAMPLING.maxTokens,
  temperature: SUGGESTION_SAMPLING.temperature,
};

interface Flight {
  id: string;
  abort: AbortController;
  utteranceEndAt: number;
  requestSentAt: number;
  firstTokenAt: number | null;
  lastTokenAt: number | null;
  raw: string;
  settled: boolean;
  timers: TimerHandle[];
  inserted: Promise<boolean>;
}

/**
 * Generates at most ONE suggestion at a time for one session.
 *
 * - Triggered by a saved prospect final, at 1x or 2x only (never at instant).
 *   An isolated short prospect reply (<= 3 words, no "?") is skipped and
 *   recorded as 'skipped'; three in a row trigger (disengagement). See
 *   @cue/suggest prospect-trigger.ts. A skipped line doesn't cancel the one in flight.
 * - A newer prospect final, substantial rep speech (> 4 words or > 1.5 s; short
 *   backchannels don't count), or the session stopping cancels the suggestion
 *   in flight.
 * - No first token within firstTokenTimeoutMs (1.5 s): dropped as failed. A
 *   429 drops it too and pauses suggestions for the provider's retry-after.
 *   Nothing is retried: a late suggestion is worse than none.
 * - Every stage is timestamped (see docs/latency.md). In replay, utteranceEndAt
 *   is when the transcript line was emitted: there is no speech-to-text delay.
 */
export class SuggestionEngine {
  private current: Flight | null = null;
  private cooldownUntil = 0;
  /** Server time each completed suggestion was sent, for the browser's render report. */
  private readonly completedSentAt = new Map<string, number>();
  /** The final write for each suggestion; a render report must land after it (it needs status=complete). */
  private readonly finishWrites = new Map<string, Promise<boolean>>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly deps: {
      llm: LlmClient;
      clock: Clock;
      store: SuggestionStore;
      send: (body: ServerMessageBody) => void;
      config: SuggestionConfig;
      playbook: PlaybookForPrompt | null;
      /** When rep speech counts as taking the turn. Defaults: > 4 words or > 1.5 s. */
      backchannel?: BackchannelThresholds;
      /**
       * Whether rep speech may cancel at all (default true). False for
       * recordings with estimated timing: see repSpeechCanCancel().
       */
      cancelOnRepSpeech?: boolean;
      /** Which prospect lines trigger. Defaults: skip <= 3 words without "?"; 3 in a row trigger. */
      prospectTrigger?: ProspectTriggerThresholds;
      /**
       * At most this many model requests for the whole session (live microphone
       * mode: protects the shared Groq daily limit). Unset = no limit (replay).
       * Once reached, prospect lines get no suggestion and onLimitReached runs once.
       */
      maxRequests?: number;
      onLimitReached?: () => void;
      log?: { warn(obj: object, msg: string): void };
    },
  ) {
    this.trigger = new ProspectTrigger(deps.prospectTrigger ?? DEFAULT_PROSPECT_TRIGGER);
  }

  private readonly trigger: ProspectTrigger;
  private requests = 0;
  private limitReported = false;

  get inFlight(): boolean {
    return this.current !== null;
  }

  /** A prospect utterance was finalized and saved. */
  onProspectFinal(input: {
    utteranceId: string;
    /** Server time the final was emitted (stands in for utterance_end; see docs/latency.md). */
    emittedAt: number;
    history: readonly WindowUtterance[];
    speed: Speed;
  }): void {
    if (input.speed === 'instant') {
      this.cancel('cancelled_stopped');
      return;
    }
    const decision = this.trigger.decide(input.history.at(-1)?.text ?? '');
    if (decision.kind === 'skip') {
      // "yeah" while the previous answer streams: the suggestion in flight is still useful.
      this.recordSkip(input, decision.reason);
      return;
    }
    if (this.deps.clock.now() < this.cooldownUntil) return; // rate limited: skip, don't queue
    const max = this.deps.maxRequests;
    if (max !== undefined && this.requests >= max) {
      if (!this.limitReported) {
        this.limitReported = true;
        this.deps.onLimitReached?.();
      }
      return;
    }
    this.requests++;
    this.cancel('cancelled_newer');
    this.start(input);
  }

  /**
   * The rep is talking (interim: words and time so far; final: the whole line).
   * Substantial speech makes the suggestion moot and cancels it; a short
   * backchannel ("mm-hmm", "right") doesn't (see ./backchannel.ts).
   * Returns whether it cancelled.
   */
  onRepSpeaking(speech: RepSpeech): boolean {
    if (!this.current) return false;
    if (this.deps.cancelOnRepSpeech === false) return false; // estimated timing: see backchannel.ts
    if (!repSpeechCancelsSuggestion(speech, this.deps.backchannel)) return false;
    this.cancel('cancelled_rep_spoke');
    return true;
  }

  /** Cancel whatever is in flight (pause, seek, speed change, disconnect, shutdown, …). */
  cancel(reason: SuggestionFailureReason): void {
    const f = this.current;
    if (f) this.settle(f, { status: 'failed', reason });
  }

  /**
   * The browser painted a completed suggestion `renderDelayMs` after receiving
   * it (measured on the browser's own clock). Stored as server send time +
   * delay, so clock skew between browser and server can't corrupt it.
   */
  async onRendered(suggestionId: string, renderDelayMs: number): Promise<boolean> {
    const sentAt = this.completedSentAt.get(suggestionId);
    if (sentAt === undefined) return false;
    this.completedSentAt.delete(suggestionId);
    const renderedAt = new Date(sentAt + renderDelayMs);
    // A fast browser can report before our 'complete' write has landed: wait for it.
    const finished = this.finishWrites.get(suggestionId) ?? Promise.resolve(true);
    this.finishWrites.delete(suggestionId);
    return this.track(
      finished.then((ok) => (ok ? this.deps.store.rendered(suggestionId, renderedAt) : false)),
    );
  }

  /** Stop: cancel in-flight work and wait for its writes to finish. */
  async close(): Promise<void> {
    this.cancel('cancelled_stopped');
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ------------------------------------------------------------------ internals

  /** Record the skip (no model request, nothing sent to the browser). */
  private recordSkip(
    input: { utteranceId: string; emittedAt: number; history: readonly WindowUtterance[] },
    reason: SuggestionSkipReason,
  ): void {
    const { promptVersion } = buildSuggestionMessages({
      playbook: this.deps.playbook,
      history: input.history,
    });
    void this.track(
      this.deps.store
        .skip({
          id: randomUUID(),
          utteranceId: input.utteranceId,
          model: this.deps.config.model,
          promptVersion,
          reason,
          utteranceEndAt: new Date(input.emittedAt),
        })
        .catch((err: unknown) => {
          this.deps.log?.warn({ err }, 'could not record a skipped suggestion');
          return false;
        }),
    );
  }

  private start(input: {
    utteranceId: string;
    emittedAt: number;
    history: readonly WindowUtterance[];
  }): void {
    const { clock, config, store, send } = this.deps;
    const { messages, promptVersion } = buildSuggestionMessages({
      playbook: this.deps.playbook,
      history: input.history,
    });
    const id = randomUUID();
    const requestSentAt = clock.now();
    const flight: Flight = {
      id,
      abort: new AbortController(),
      utteranceEndAt: input.emittedAt,
      requestSentAt,
      firstTokenAt: null,
      lastTokenAt: null,
      raw: '',
      settled: false,
      timers: [],
      // Insert in parallel with the request: the database stays out of the token path.
      inserted: this.track(
        store
          .create({
            id,
            utteranceId: input.utteranceId,
            model: config.model,
            promptVersion,
            utteranceEndAt: new Date(input.emittedAt),
            requestSentAt: new Date(requestSentAt),
          })
          .catch(() => false),
      ),
    };
    this.current = flight;
    send({ type: 'suggestionStarted', suggestionId: id, utteranceId: input.utteranceId });

    flight.timers.push(
      clock.setTimeout(() => {
        if (flight.firstTokenAt === null)
          this.settle(flight, { status: 'failed', reason: 'first_token_timeout' });
      }, config.firstTokenTimeoutMs),
      clock.setTimeout(() => {
        this.settle(flight, { status: 'failed', reason: 'timeout' });
      }, config.totalTimeoutMs),
    );

    void this.track(this.consume(flight, messages));
  }

  private async consume(
    flight: Flight,
    messages: ReturnType<typeof buildSuggestionMessages>['messages'],
  ) {
    const { llm, clock, config, send } = this.deps;
    try {
      for await (const delta of llm.stream(
        {
          model: config.model,
          messages,
          temperature: config.temperature,
          stop: ['\n'],
          ...modelRequestSettings(config.model, config.maxTokens),
        },
        flight.abort.signal,
      )) {
        if (flight.settled) return;
        const now = clock.now();
        flight.firstTokenAt ??= now;
        flight.lastTokenAt = now;
        flight.raw += delta;
        send({
          type: 'suggestionToken',
          suggestionId: flight.id,
          text: cleanSuggestion(flight.raw),
        });
        // Enough words: stop generating now rather than wait for the model.
        if (wordCount(cleanSuggestion(flight.raw)) >= MAX_SUGGESTION_WORDS) break;
      }
      if (flight.settled) return;
      const text = cleanSuggestion(flight.raw);
      if (!text || flight.firstTokenAt === null || flight.lastTokenAt === null) {
        this.settle(flight, { status: 'failed', reason: 'empty_output' });
      } else {
        this.settle(flight, { status: 'complete' });
      }
    } catch (err) {
      if (flight.settled) return; // we aborted it (cancel/timeout); already recorded
      if (err instanceof LlmError && err.kind === 'rate_limited') {
        this.cooldownUntil = clock.now() + (err.opts.retryAfterMs ?? 10_000);
        this.settle(flight, { status: 'failed', reason: 'rate_limited' });
      } else {
        this.deps.log?.warn({ err }, 'suggestion request failed');
        this.settle(flight, { status: 'failed', reason: 'api_error' });
      }
    }
  }

  /** Record the outcome exactly once: stop timers and the request, tell the browser, save. */
  private settle(
    flight: Flight,
    outcome: { status: 'complete' } | { status: 'failed'; reason: SuggestionFailureReason },
  ): void {
    if (flight.settled) return;
    flight.settled = true;
    for (const t of flight.timers) this.deps.clock.clearTimeout(t);
    flight.abort.abort();
    if (this.current === flight) this.current = null;

    const { send, store, clock } = this.deps;
    const text = cleanSuggestion(flight.raw);
    let save: Parameters<SuggestionStore['finish']>[1];
    if (
      outcome.status === 'complete' &&
      flight.firstTokenAt !== null &&
      flight.lastTokenAt !== null
    ) {
      send({
        type: 'suggestionCompleted',
        suggestionId: flight.id,
        text,
        firstTokenMs: Math.max(0, flight.firstTokenAt - flight.utteranceEndAt),
        lastTokenMs: Math.max(0, flight.lastTokenAt - flight.utteranceEndAt),
      });
      this.completedSentAt.set(flight.id, clock.now());
      save = {
        status: 'complete',
        text,
        firstTokenAt: new Date(flight.firstTokenAt),
        lastTokenAt: new Date(flight.lastTokenAt),
      };
    } else {
      const reason = outcome.status === 'failed' ? outcome.reason : 'empty_output';
      send({ type: 'suggestionDropped', suggestionId: flight.id, reason });
      save = {
        status: 'failed',
        reason,
        text,
        firstTokenAt: flight.firstTokenAt === null ? null : new Date(flight.firstTokenAt),
      };
    }
    const write = this.track(
      flight.inserted.then((ok) => (ok ? store.finish(flight.id, save) : false)).catch(() => false),
    );
    this.finishWrites.set(flight.id, write);
    void write.finally(() => {
      // Keep it only as long as a render report might still need it.
      if (outcome.status !== 'complete') this.finishWrites.delete(flight.id);
    });
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p)).catch(() => undefined);
    return p;
  }
}
