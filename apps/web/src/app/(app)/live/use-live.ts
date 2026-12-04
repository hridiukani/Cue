'use client';

import {
  type ClientMessage,
  type FeedbackSignal,
  parseServerMessage,
  PROTOCOL_VERSION,
  type Speaker,
} from '@cue/shared';
import { useEffect, useMemo, useReducer, useRef } from 'react';
import { initialLiveState, liveReducer, shouldReconnectLive } from '@/lib/live-state';
import { MicError, type MicHandle, startMic } from '@/lib/mic-capture';
import { healthUrlFor, waitForRealtime, type WakeDeps } from '@/lib/realtime-wake';
import { MAX_RECONNECT_ATTEMPTS, reconnectDelayMs } from '@/lib/replay-state';

const browserWakeDeps: WakeDeps = {
  fetch: (url, init) => fetch(url, init),
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => {
      clearTimeout(t);
    };
  },
  timeout: (ms) => AbortSignal.timeout(ms),
};

/**
 * Owns the realtime WebSocket and the microphone for the live page (local only).
 *
 * - Connects like the replay page (wake, single-use ticket, hello, resume).
 * - Mic frames are sent as binary only while the server has confirmed a live
 *   session ON THIS SOCKET and it is playing. Anything else is dropped here, so
 *   the server never sees audio it would refuse.
 * - After a reconnect the session resumes paused; the mic stays open but nothing
 *   is sent until the person presses Resume (the server never reopens the
 *   speech-to-text stream by itself).
 */
export function useLive(opts: { wsUrl: string; getTicket: () => Promise<string> }) {
  const { wsUrl, getTicket } = opts;
  const [state, dispatch] = useReducer(liveReducer, undefined, initialLiveState);

  const socketRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  /** The server confirmed a live session on the current socket. */
  const attachedRef = useRef(false);
  const playingRef = useRef(false);
  const pendingStartRef = useRef<{ playbookId: string | null } | null>(null);
  const micRef = useRef<MicHandle | null>(null);
  const reconnectRef = useRef<() => void>(() => undefined);
  const completedAtRef = useRef(new Map<string, number>());

  // Audio may only flow while the server says this session is playing.
  useEffect(() => {
    playingRef.current = state.playback === 'playing';
  }, [state.playback]);

  useEffect(() => {
    let disposed = false;
    const isDisposed = () => disposed;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const send = (msg: ClientMessage) => {
      const s = socketRef.current;
      if (s?.readyState === WebSocket.OPEN) s.send(JSON.stringify(msg));
    };

    const scheduleRetry = (code: number) => {
      attempt += 1;
      if (attempt > MAX_RECONNECT_ATTEMPTS) {
        dispatch({ type: 'gave_up' });
        return;
      }
      dispatch({ type: 'socket_closed', code, attempt, willRetry: true });
      retryTimer = setTimeout(() => void connect(), reconnectDelayMs(attempt));
    };

    async function connect(): Promise<void> {
      const wake = await waitForRealtime(
        healthUrlFor(wsUrl),
        {
          onSlow: () => {
            dispatch({ type: 'waking' });
          },
          isCancelled: isDisposed,
        },
        browserWakeDeps,
      );
      if (wake === 'cancelled' || isDisposed()) return;
      if (wake === 'timeout') {
        dispatch({ type: 'wake_failed' });
        return;
      }
      dispatch({ type: 'connecting' });
      let ticket: string;
      try {
        ticket = await getTicket();
      } catch {
        if (!isDisposed()) scheduleRetry(1006);
        return;
      }
      if (isDisposed()) return;

      const socket = new WebSocket(wsUrl);
      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      attachedRef.current = false;
      socket.onopen = () => {
        socket.send(
          JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ticket } satisfies ClientMessage),
        );
      };
      socket.onmessage = (ev: MessageEvent<string>) => {
        const parsed = parseServerMessage(ev.data);
        if (!parsed.ok) return;
        const m = parsed.message;
        if (m.type === 'ready') {
          attempt = 0;
          const pending = pendingStartRef.current;
          if (sessionIdRef.current) send({ type: 'resume', sessionId: sessionIdRef.current });
          else if (pending) {
            pendingStartRef.current = null;
            send({
              type: 'startLive',
              ...(pending.playbookId ? { playbookId: pending.playbookId } : {}),
            });
          }
        }
        if (m.type === 'liveSession') {
          sessionIdRef.current = m.sessionId;
          attachedRef.current = true;
        }
        if (m.type === 'suggestionCompleted') {
          completedAtRef.current.set(m.suggestionId, performance.now());
        }
        dispatch({ type: 'server', message: m });
      };
      socket.onclose = (ev) => {
        if (socketRef.current === socket) {
          socketRef.current = null;
          attachedRef.current = false;
        }
        micRef.current?.reset();
        if (isDisposed()) return;
        if (ev.code === 4404) sessionIdRef.current = null;
        if (shouldReconnectLive(ev.code)) scheduleRetry(ev.code);
        else dispatch({ type: 'socket_closed', code: ev.code, attempt, willRetry: false });
      };
    }

    reconnectRef.current = () => {
      attempt = 0;
      if (retryTimer) clearTimeout(retryTimer);
      void connect();
    };
    void connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      socketRef.current?.close(1000, 'page closed');
      socketRef.current = null;
      const mic = micRef.current;
      micRef.current = null;
      void mic?.stop();
    };
  }, [getTicket, wsUrl]);

  const controls = useMemo(() => {
    const send = (msg: ClientMessage) => {
      const s = socketRef.current;
      if (s?.readyState === WebSocket.OPEN) s.send(JSON.stringify(msg));
    };
    const onFrame = (frame: Uint8Array<ArrayBuffer>) => {
      const s = socketRef.current;
      if (s?.readyState !== WebSocket.OPEN || !attachedRef.current || !playingRef.current) return;
      s.send(frame); // binary; the server forwards it and keeps nothing
    };
    const openMic = async (): Promise<boolean> => {
      if (micRef.current) return true;
      dispatch({ type: 'mic', status: 'starting' });
      try {
        const mic = await startMic({
          onFrame,
          onLevel: (db) => {
            dispatch({ type: 'level', db });
          },
        });
        micRef.current = mic;
        dispatch({ type: 'mic', status: 'on', settings: mic.settings });
        return true;
      } catch (err) {
        const e = err instanceof MicError ? err : new MicError('error', String(err));
        dispatch({ type: 'mic', status: e.kind, error: e.message });
        return false;
      }
    };
    return {
      /** Open the mic (a user gesture), then start a new live session. */
      start: async (playbookId: string | null = null) => {
        if (!(await openMic())) return;
        sessionIdRef.current = null;
        if (socketRef.current?.readyState === WebSocket.OPEN) {
          send({ type: 'startLive', ...(playbookId ? { playbookId } : {}) });
        } else {
          pendingStartRef.current = { playbookId };
        }
      },
      /** Resume sending (reopens the mic first if it was stopped). */
      play: async () => {
        if (!(await openMic())) return;
        micRef.current?.reset();
        send({ type: 'play' });
      },
      pause: () => {
        micRef.current?.reset();
        send({ type: 'pause' });
      },
      /** Pause the session and release the microphone. */
      stopMic: async () => {
        send({ type: 'pause' });
        const mic = micRef.current;
        micRef.current = null;
        await mic?.stop();
        dispatch({ type: 'mic', status: 'off' });
      },
      setSpeaker: (speaker: Speaker) => {
        send({ type: 'setSpeaker', speaker });
      },
      sendFeedback: (suggestionId: string, signal: FeedbackSignal) => {
        send({ type: 'feedback', suggestionId, signal });
      },
      reportRendered: (suggestionId: string) => {
        const arrivedAt = completedAtRef.current.get(suggestionId);
        if (arrivedAt === undefined) return;
        completedAtRef.current.delete(suggestionId);
        const renderDelayMs = Math.max(0, Math.round(performance.now() - arrivedAt));
        send({ type: 'suggestionRendered', suggestionId, renderDelayMs });
        dispatch({ type: 'suggestion_rendered', suggestionId, renderDelayMs });
      },
      reconnectNow: () => {
        reconnectRef.current();
      },
      dismissBanner: () => {
        dispatch({ type: 'dismiss_banner' });
      },
    };
  }, []);

  return { state, ...controls };
}
