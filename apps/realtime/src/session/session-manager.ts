import {
  appendSessionUtterance,
  createLiveSession,
  createReplaySession,
  createSuggestion,
  type Db,
  endIdleSessions,
  endSession,
  finishSuggestion,
  getPlaybook,
  getRecording,
  getRecordingUtterances,
  getSession,
  listSessionUtterances,
  type SessionMode,
  type SessionUtterance,
  recordSkippedSuggestion,
  setSuggestionRendered,
  updateSessionPosition,
} from '@cue/db';
import type { Speed } from '@cue/shared';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Clock, TimerHandle } from '../clock';
import type { LiveMicConfig, SttConfig } from '../config';
import { LiveSource, type LiveFinalMeasurement } from '../sources/live-source';
import { SttSource, type SttFinalMeasurement } from '../sources/stt-source';
import { loadSttProvider, type SttProvider } from '../sources/stt/provider';
import { SYNTHETIC_AUDIO_LABEL } from '../sources/stt/synthetic-audio';
import { loadSyntheticCall } from '../sources/stt/synthetic-store';
import { TranscriptSource, type TimedUtterance } from '../sources/transcript-source';
import {
  DEFAULT_SUGGESTION_CONFIG,
  type SuggestionConfig,
  SuggestionEngine,
  type SuggestionStore,
} from '../suggestions/engine';
import { repSpeechCanCancel } from '../suggestions/backchannel';
import type { LlmClient, PlaybookForPrompt } from '@cue/suggest';
import { ReplaySession, type SessionStore, utteranceSignature } from './replay-session';

export const IDLE_SESSION_MS = 60 * 60 * 1000;
const IDLE_SWEEP_EVERY_MS = 5 * 60 * 1000;

export type StartResult =
  | { ok: true; session: ReplaySession }
  | { ok: false; error: 'not_found' | 'empty_recording' | 'playbook_not_found' };

export type StartLiveResult =
  | { ok: true; session: ReplaySession }
  | { ok: false; error: 'disabled' | 'playbook_not_found' | 'provider_unavailable' };

/** Every live result row says what it is. Never audio, never transcript text. */
export const LIVE_RESULTS_LABEL =
  "live microphone, the developer's own voice (not synthetic speech, not a real call)";

export type ResumeResult =
  | { ok: true; session: ReplaySession; saved: SessionUtterance[] }
  | { ok: false; error: 'not_found' | 'not_live' | 'recording_missing' };

interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SuggestionDeps {
  /** null = suggestions disabled (no API key); sessions tell the browser so. */
  llm: LlmClient | null;
  config: Pick<SuggestionConfig, 'model' | 'firstTokenTimeoutMs' | 'totalTimeoutMs'>;
}

/**
 * Creates, resumes and restarts replay sessions, and runs the idle cleanup.
 * Every database call is scoped to the owning user (stores below), so one
 * user can never touch another's session or suggestions.
 */
export class SessionManager {
  private readonly active = new Map<string, { session: ReplaySession; userId: string }>();
  private sweepTimer: TimerHandle | null = null;
  private sttProvider: Promise<SttProvider> | null = null;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly suggestions: SuggestionDeps = {
      llm: null,
      config: { model: 'none', firstTokenTimeoutMs: 1500, totalTimeoutMs: 5000 },
    },
    /** Speech-to-text spike; null (the default, CUE_STT_PROVIDER=off) = transcript replay only. */
    private readonly stt: SttConfig | null = null,
    /** Live microphone mode; null (the default, CUE_LIVE_MIC=off) = no live sessions at all. */
    private readonly liveMic: LiveMicConfig | null = null,
  ) {}

  private liveProvider: Promise<SttProvider> | null = null;

  /** Whether this server accepts live microphone sessions. */
  get liveMicEnabled(): boolean {
    return this.liveMic !== null;
  }

  private storeFor(userId: string, callId: string, mode: SessionMode = 'replay'): SessionStore {
    return {
      append: (u) => appendSessionUtterance(this.db, userId, callId, u, mode),
      savePosition: (ms) => updateSessionPosition(this.db, userId, callId, ms, mode),
      end: (status, ms) => endSession(this.db, userId, callId, status, ms, mode),
    };
  }

  private suggestionStoreFor(userId: string, callId: string): SuggestionStore {
    return {
      create: (s) => createSuggestion(this.db, userId, { ...s, callId }),
      finish: (id, outcome) => finishSuggestion(this.db, userId, id, outcome),
      rendered: (id, at) => setSuggestionRendered(this.db, userId, id, at),
      skip: (s) => recordSkippedSuggestion(this.db, userId, { ...s, callId }),
    };
  }

  private async build(
    userId: string,
    callId: string,
    recordingId: string,
    playbookId: string | null,
    saved: SessionUtterance[],
  ): Promise<ReplaySession | null> {
    const [recording, utterances, playbookRow] = await Promise.all([
      getRecording(this.db, recordingId),
      getRecordingUtterances(this.db, recordingId),
      playbookId ? getPlaybook(this.db, userId, playbookId) : Promise.resolve(null),
    ]);
    if (!recording || utterances.length === 0) return null;
    const playbook: PlaybookForPrompt | null = playbookRow
      ? {
          name: playbookRow.name,
          productDescription: playbookRow.productDescription,
          idealCustomer: playbookRow.idealCustomer,
          objections: playbookRow.objections,
          toneNotes: playbookRow.toneNotes,
        }
      : null;

    const source = await this.sourceFor(recording, utterances);
    const { llm, config } = this.suggestions;
    const session = new ReplaySession(
      {
        mode: 'replay',
        sessionId: callId,
        recordingId,
        playbookId: playbookRow?.id ?? null,
        title: recording.title,
        durationMs: source.durationMs,
        timing: recording.timing,
      },
      source,
      this.storeFor(userId, callId),
      this.clock,
      {
        savedSignatures: saved.map((u) =>
          utteranceSignature({
            speaker: u.speaker,
            startMs: u.startedMs,
            endMs: u.endedMs,
            text: u.text,
          }),
        ),
        history: saved.map((u) => ({ speaker: u.speaker, text: u.text })),
        onFinished: (s) => {
          this.active.delete(s.id);
        },
        ...(llm
          ? {
              suggestions: {
                info: { available: true, model: config.model, playbook: playbook?.name ?? null },
                create: (send) =>
                  new SuggestionEngine({
                    llm,
                    clock: this.clock,
                    store: this.suggestionStoreFor(userId, callId),
                    send,
                    config: { ...DEFAULT_SUGGESTION_CONFIG, ...config },
                    playbook,
                    // Rep timing in estimated recordings is invented: it never cancels.
                    cancelOnRepSpeech: repSpeechCanCancel(recording.timing),
                    log: this.log,
                  }),
              },
            }
          : {}),
      },
    );
    this.active.set(callId, { session, userId });
    return session;
  }

  /**
   * The transcript replay, unless the speech-to-text spike is on AND this
   * recording has synthetic audio. With the flag off this is always the
   * transcript, exactly as before.
   */
  private async sourceFor(
    recording: { id: string; datasetId: string; externalId: string },
    utterances: readonly TimedUtterance[],
  ): Promise<TranscriptSource | SttSource> {
    const stt = this.stt;
    if (!stt) return new TranscriptSource(utterances, this.clock);
    try {
      const call = await loadSyntheticCall(stt.blobDir, recording, stt.variant);
      if (!call) return new TranscriptSource(utterances, this.clock);
      const provider = await (this.sttProvider ??= loadSttProvider(stt));
      return await SttSource.create({
        ...call,
        variant: stt.variant,
        provider,
        cloud: stt.cloud,
        blobDir: stt.blobDir,
        clock: this.clock,
        onMeasurement: (m) => void this.recordSttMeasurement(stt, provider, recording, m),
      });
    } catch (err) {
      this.log.error(
        { err, recordingId: recording.id },
        'speech-to-text source unavailable; replaying the transcript instead',
      );
      return new TranscriptSource(utterances, this.clock);
    }
  }

  /** Endpointing measurements go to a gitignored results file, never the database. */
  private async recordSttMeasurement(
    stt: SttConfig,
    provider: SttProvider,
    recording: { id: string; externalId: string },
    m: SttFinalMeasurement,
  ): Promise<void> {
    try {
      await mkdir(stt.resultsDir, { recursive: true });
      const row = {
        label: SYNTHETIC_AUDIO_LABEL,
        provider: provider.name,
        settings: provider.settings,
        variant: stt.variant,
        recordingId: recording.id,
        externalId: recording.externalId,
        ...m,
      };
      await appendFile(
        path.join(stt.resultsDir, 'server-measurements.jsonl'),
        `${JSON.stringify(row)}
`,
      );
    } catch (err) {
      this.log.warn({ err }, 'could not write the speech-to-text measurement');
    }
  }

  /** New live microphone session (a new `calls` row, mode 'live'). Only with CUE_LIVE_MIC on. */
  async startLive(userId: string, playbookId: string | null = null): Promise<StartLiveResult> {
    const live = this.liveMic;
    if (!live) return { ok: false, error: 'disabled' };
    let provider: SttProvider;
    try {
      provider = await this.loadLiveProvider(live);
    } catch (err) {
      this.log.error({ err }, 'live microphone: speech-to-text provider unavailable');
      return { ok: false, error: 'provider_unavailable' };
    }
    const call = await createLiveSession(this.db, userId, playbookId);
    if (!call) return { ok: false, error: 'playbook_not_found' };
    const session = await this.buildLive(
      userId,
      call.id,
      call.playbookId,
      call.title,
      0,
      [],
      provider,
      live,
    );
    session.begin(0, '1x', false);
    this.log.info({ sessionId: call.id, userId }, 'live microphone session started');
    return { ok: true, session };
  }

  private async resumeLive(userId: string, sessionId: string): Promise<ResumeResult> {
    const live = this.liveMic;
    if (!live) return { ok: false, error: 'not_found' };
    const call = await getSession(this.db, userId, sessionId, 'live');
    if (!call) return { ok: false, error: 'not_found' };
    if (call.status !== 'live') return { ok: false, error: 'not_live' };
    const saved = await listSessionUtterances(this.db, userId, sessionId, 'live');
    const existing = this.active.get(sessionId);
    if (existing?.userId === userId) return { ok: true, session: existing.session, saved };
    let provider: SttProvider;
    try {
      provider = await this.loadLiveProvider(live);
    } catch (err) {
      this.log.error({ err }, 'live microphone: speech-to-text provider unavailable');
      return { ok: false, error: 'recording_missing' };
    }
    const session = await this.buildLive(
      userId,
      sessionId,
      call.playbookId,
      call.title,
      call.positionMs,
      saved,
      provider,
      live,
    );
    // Never reopen the mic by itself after a reconnect: the person presses Resume.
    session.begin(call.positionMs, '1x', true);
    this.log.info(
      { sessionId, userId, positionMs: call.positionMs },
      'live microphone session resumed',
    );
    return { ok: true, session, saved };
  }

  private loadLiveProvider(live: LiveMicConfig): Promise<SttProvider> {
    this.liveProvider ??= loadSttProvider(live.stt).catch((err: unknown) => {
      this.liveProvider = null; // let a later attempt try again
      throw err;
    });
    return this.liveProvider;
  }

  private async buildLive(
    userId: string,
    callId: string,
    playbookId: string | null,
    title: string,
    positionMs: number,
    saved: SessionUtterance[],
    provider: SttProvider,
    live: LiveMicConfig,
  ): Promise<ReplaySession> {
    const playbookRow = playbookId ? await getPlaybook(this.db, userId, playbookId) : null;
    const playbook: PlaybookForPrompt | null = playbookRow
      ? {
          name: playbookRow.name,
          productDescription: playbookRow.productDescription,
          idealCustomer: playbookRow.idealCustomer,
          objections: playbookRow.objections,
          toneNotes: playbookRow.toneNotes,
        }
      : null;
    // The session is created below; the source's callbacks reach it through this holder.
    const holder: { session: ReplaySession | null } = { session: null };
    const source = new LiveSource({
      provider,
      clock: this.clock,
      label: `live/${callId.slice(0, 8)}`,
      startPositionMs: positionMs,
      onBacklog: () => {
        holder.session?.sendStatus(
          'warning',
          'audio_backlog',
          'Your audio is queuing on the way to the speech-to-text service; transcripts will lag.',
        );
      },
    });
    const { llm, config } = this.suggestions;
    const session = new ReplaySession(
      {
        mode: 'live',
        sessionId: callId,
        playbookId: playbookRow?.id ?? null,
        title,
        sttProvider: provider.name,
      },
      source,
      this.storeFor(userId, callId, 'live'),
      this.clock,
      {
        savedSignatures: saved.map((u) =>
          utteranceSignature({
            speaker: u.speaker,
            startMs: u.startedMs,
            endMs: u.endedMs,
            text: u.text,
          }),
        ),
        history: saved.map((u) => ({ speaker: u.speaker, text: u.text })),
        onFinished: (s) => {
          this.active.delete(s.id);
        },
        onFinalSaved: (e, utteranceId) => {
          const m = source.takeMeasurement(e.key);
          if (m) void this.recordLiveMeasurement(live, provider, callId, utteranceId, m);
        },
        ...(llm
          ? {
              suggestions: {
                info: { available: true, model: config.model, playbook: playbook?.name ?? null },
                create: (send) =>
                  new SuggestionEngine({
                    llm,
                    clock: this.clock,
                    store: this.suggestionStoreFor(userId, callId),
                    send,
                    config: { ...DEFAULT_SUGGESTION_CONFIG, ...config },
                    playbook,
                    cancelOnRepSpeech: true, // live timing is real
                    maxRequests: live.maxSuggestionsPerSession,
                    onLimitReached: () => {
                      holder.session?.sendStatus(
                        'warning',
                        'suggestion_cap',
                        `Suggestion limit for this session reached (${String(live.maxSuggestionsPerSession)}). The transcript continues; start a new session for more suggestions.`,
                      );
                    },
                    log: this.log,
                  }),
              },
            }
          : {}),
      },
    );
    holder.session = session;
    this.active.set(callId, { session, userId });
    return session;
  }

  /** Live timing goes to a gitignored results file: numbers and labels only, no audio, no text. */
  private async recordLiveMeasurement(
    live: LiveMicConfig,
    provider: SttProvider,
    sessionId: string,
    utteranceId: string,
    m: LiveFinalMeasurement,
  ): Promise<void> {
    try {
      await mkdir(live.resultsDir, { recursive: true });
      const row = {
        label: LIVE_RESULTS_LABEL,
        provider: provider.name,
        settings: provider.settings,
        sessionId,
        utteranceId,
        ...m,
      };
      await appendFile(
        path.join(live.resultsDir, 'live-measurements.jsonl'),
        `${JSON.stringify(row)}\n`,
      );
    } catch (err) {
      this.log.warn({ err }, 'could not write the live measurement');
    }
  }

  /** New replay of a recording (a new `calls` row owned by the user). */
  async start(
    userId: string,
    recordingId: string,
    speed: Speed,
    fromMs = 0,
    playbookId: string | null = null,
  ): Promise<StartResult> {
    const recording = await getRecording(this.db, recordingId);
    if (!recording) return { ok: false, error: 'not_found' };
    const call = await createReplaySession(this.db, userId, recordingId, fromMs, playbookId);
    // The recording exists, so a null here means the playbook isn't the user's.
    if (!call) return { ok: false, error: 'playbook_not_found' };
    const session = await this.build(userId, call.id, recordingId, call.playbookId, []);
    if (!session) {
      await endSession(this.db, userId, call.id, 'failed', fromMs);
      return { ok: false, error: 'empty_recording' };
    }
    session.begin(fromMs, speed, false);
    this.log.info({ sessionId: call.id, recordingId, userId }, 'replay started');
    return { ok: true, session };
  }

  /**
   * Continue a live session after a reconnect or a server restart. Starts
   * paused at the saved position; already-saved finals are never re-saved.
   */
  async resume(userId: string, sessionId: string): Promise<ResumeResult> {
    const call = await getSession(this.db, userId, sessionId);
    // With live mode off, a live session is simply not found (as before live mode existed).
    if (!call && this.liveMic) return this.resumeLive(userId, sessionId);
    if (!call) return { ok: false, error: 'not_found' }; // missing OR not theirs: same answer
    if (call.status !== 'live') return { ok: false, error: 'not_live' };
    const saved = await listSessionUtterances(this.db, userId, sessionId);

    const existing = this.active.get(sessionId);
    if (existing?.userId === userId) return { ok: true, session: existing.session, saved };

    if (!call.recordingId) return { ok: false, error: 'recording_missing' };
    const session = await this.build(userId, sessionId, call.recordingId, call.playbookId, saved);
    if (!session) return { ok: false, error: 'recording_missing' };
    session.begin(call.positionMs, '1x', true);
    this.log.info({ sessionId, userId, positionMs: call.positionMs }, 'replay resumed');
    return { ok: true, session, saved };
  }

  /**
   * Backward seek: utterances are append-only, so end this session and start
   * a new one at the earlier position, with the same playbook. The old
   * session keeps everything it saved.
   */
  async restartFrom(
    old: ReplaySession,
    userId: string,
    toMs: number,
    speed: Speed,
  ): Promise<StartResult> {
    if (old.info.mode !== 'replay') return { ok: false, error: 'not_found' };
    await old.finish('ended', { silent: true });
    return this.start(userId, old.info.recordingId, speed, toMs, old.info.playbookId);
  }

  /** End abandoned sessions (live, no activity for an hour). Runs now and every 5 minutes. */
  startIdleCleanup(): void {
    const sweep = async () => {
      try {
        const n = await endIdleSessions(this.db, IDLE_SESSION_MS);
        if (n > 0) this.log.info({ ended: n }, 'ended idle sessions');
      } catch (err) {
        this.log.error({ err }, 'idle session cleanup failed');
      }
      this.sweepTimer = this.clock.setTimeout(() => void sweep(), IDLE_SWEEP_EVERY_MS);
    };
    void sweep();
  }

  /**
   * Graceful shutdown: pause every session, finish saving, and record its
   * position. Sessions stay LIVE so clients can resume after the restart.
   */
  async shutdown(): Promise<void> {
    if (this.sweepTimer) this.clock.clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    const sessions = [...this.active.values()];
    this.active.clear();
    await Promise.all(sessions.map(({ session }) => session.suspend()));
    this.log.info({ suspended: sessions.length }, 'sessions suspended for shutdown');
  }
}
