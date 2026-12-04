import { CLOSE_CODE, type Speaker } from '@cue/shared';
import {
  initialReplayState,
  type ReplayAction,
  replayReducer,
  type ReplayState,
  shouldReconnect,
} from './replay-state';

/**
 * UI state of the live microphone page (local only, CUE_LIVE_MIC). The
 * transcript, suggestions, banners and connection work exactly like replay,
 * so this extends the replay reducer and only adds what is live-specific: the
 * microphone, the Rep/Prospect role, and the live-only server messages.
 */

export type MicStatus =
  | 'off' // not started (or stopped)
  | 'starting' // asking for permission / opening the audio pipeline
  | 'on'
  | 'denied' // the person refused microphone access
  | 'unsupported' // not Chromium (needs a 16 kHz AudioContext and AudioWorklet)
  | 'error';

export interface LiveState extends ReplayState {
  /** The role the person is speaking as, as confirmed by the server. */
  speaker: Speaker;
  /** Where the mic audio goes (from the server), shown in the notice. */
  sttProvider: string | null;
  mic: MicStatus;
  micError: string | null;
  /** Input level for the meter, dBFS. */
  levelDb: number;
  /** What the browser actually applied (sample rate, echo cancellation, …), for the record. */
  micSettings: string | null;
}

export type LiveAction =
  | ReplayAction
  | { type: 'mic'; status: MicStatus; error?: string; settings?: string }
  | { type: 'level'; db: number };

export function initialLiveState(): LiveState {
  return {
    ...initialReplayState(0),
    speaker: 'rep',
    sttProvider: null,
    mic: 'off',
    micError: null,
    levelDb: -100,
    micSettings: null,
  };
}

/** Live sessions also stop retrying when the server refused the audio itself. */
export function shouldReconnectLive(code: number): boolean {
  return (
    shouldReconnect(code) && code !== CLOSE_CODE.audioTooFast && code !== CLOSE_CODE.messageTooLarge
  );
}

export function liveReducer(state: LiveState, action: LiveAction): LiveState {
  if (action.type === 'mic') {
    return {
      ...state,
      mic: action.status,
      micError: action.error ?? null,
      micSettings: action.settings ?? state.micSettings,
      levelDb: action.status === 'on' ? state.levelDb : -100,
    };
  }
  if (action.type === 'level') return { ...state, levelDb: action.db };

  if (action.type === 'socket_closed') {
    if (action.code === CLOSE_CODE.audioTooFast || action.code === CLOSE_CODE.messageTooLarge) {
      return {
        ...state,
        interims: {},
        banner: {
          level: 'error',
          message:
            action.code === CLOSE_CODE.audioTooFast
              ? 'The server refused the audio (sent faster than real time). Reload the page to start again.'
              : 'The server refused an audio frame. Reload the page to start again.',
        },
      };
    }
    const next = { ...state, ...replayReducer(state, action) };
    if (action.code === CLOSE_CODE.notFound) {
      return {
        ...next,
        banner: { level: 'error', message: 'This live session has ended.', action: 'restart' },
      };
    }
    return next;
  }

  if (action.type === 'server') {
    const m = action.message;
    if (m.type === 'liveSession') {
      const same = m.sessionId === state.sessionId;
      return {
        ...state,
        sessionId: m.sessionId,
        speaker: m.speaker,
        sttProvider: m.sttProvider,
        suggestions: m.suggestions,
        ...(same
          ? {}
          : {
              suggestion: null,
              pastSuggestions: [],
              finals: [],
              interims: {},
              banner: state.banner?.action === 'restart' ? null : state.banner,
            }),
      };
    }
    if (m.type === 'speaker') return { ...state, speaker: m.speaker };
    if (m.type === 'status' && m.code === 'source_error') {
      // Retryable: the banner's button resumes (which reopens speech-to-text).
      return {
        ...state,
        banner: { level: 'error', message: m.message, ...(m.retryable ? { action: 'retry' } : {}) },
      };
    }
  }

  return { ...state, ...replayReducer(state, action) };
}
