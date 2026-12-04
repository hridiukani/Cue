'use client';

import type { Speaker } from '@cue/shared';
import { useEffect, useRef, useState } from 'react';
import { buttonClass } from '@/components/button-styles';
import { formatDuration } from '@/lib/call-filters';
import type { LiveState } from '@/lib/live-state';
import { speakerForKey } from '@/lib/live-keys';
import { getRealtimeTicket } from '../calls/actions';
import { SuggestionPanel } from '../calls/[id]/suggestion-panel';
import { useLive } from './use-live';

const ROLE: Record<Speaker, string> = { rep: 'Rep', prospect: 'Prospect' };

export function LiveCall({
  playbooks,
  wsUrl,
}: {
  playbooks: { id: string; name: string }[];
  wsUrl: string;
}) {
  const live = useLive({ wsUrl, getTicket: getRealtimeTicket });
  const { state } = live;
  const [playbookId, setPlaybookId] = useState('');

  const connected = state.connection === 'open';
  const started = state.playback !== 'idle' && state.sessionId !== null;
  const finished = state.playback === 'ended' || state.playback === 'failed';
  const playing = state.playback === 'playing';

  // R / P switch roles (not while typing, not with modifiers, not held).
  const { setSpeaker } = live;
  useEffect(() => {
    if (!started || finished) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const speaker = speakerForKey({
        key: e.key,
        repeat: e.repeat,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        targetTag: target?.tagName ?? null,
        targetEditable: target?.isContentEditable ?? false,
      });
      if (!speaker) return;
      e.preventDefault();
      setSpeaker(speaker);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [started, finished, setSpeaker]);

  return (
    <div className="space-y-5">
      <PrivacyNotice provider={state.sttProvider} micOn={state.mic === 'on'} />

      {state.banner && (
        <div
          role="alert"
          className={`flex flex-wrap items-center gap-3 rounded-sm border px-4 py-2 text-sm ${
            state.banner.level === 'error'
              ? 'border-destructive/40 text-destructive'
              : 'border-signal/40 text-foreground'
          }`}
        >
          <span className="flex-1">{state.banner.message}</span>
          {state.banner.action && (
            <button
              type="button"
              className={buttonClass('secondary')}
              onClick={() => {
                const action = state.banner?.action;
                if (action === 'retry') void live.play();
                else if (action === 'reconnect') live.reconnectNow();
                else if (action === 'restart') void live.start(playbookId || null);
                live.dismissBanner();
              }}
            >
              {
                { retry: 'Resume', reconnect: 'Reconnect', restart: 'Start a new session' }[
                  state.banner.action
                ]
              }
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={live.dismissBanner}
            className="opacity-60 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}
      {state.micError && (
        <p className="text-sm text-destructive" role="alert">
          {state.micError}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-8 gap-y-3 border-y border-rule py-5">
        {!started || finished ? (
          <button
            type="button"
            disabled={!connected || state.mic === 'starting'}
            onClick={() => void live.start(playbookId || null)}
            className={buttonClass('primary')}
          >
            {state.mic === 'starting' ? 'Opening the microphone…' : '● Start microphone'}
          </button>
        ) : playing ? (
          <button type="button" onClick={live.pause} className={buttonClass('primary')}>
            ❚❚ Pause
          </button>
        ) : (
          <button
            type="button"
            disabled={!connected}
            onClick={() => void live.play()}
            className={buttonClass('primary')}
          >
            ● Resume microphone
          </button>
        )}
        {started && !finished && state.mic === 'on' && (
          <button
            type="button"
            onClick={() => void live.stopMic()}
            className={buttonClass('secondary')}
          >
            Release microphone
          </button>
        )}

        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Playbook</span>
          <select
            value={playbookId}
            disabled={started && !finished}
            onChange={(e) => {
              setPlaybookId(e.target.value);
            }}
            className="max-w-44 border-0 border-b border-border bg-transparent py-1 text-[15px] focus:border-ring focus:outline-none"
          >
            <option value="">None (generic)</option>
            {playbooks.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        <span className="ml-auto flex items-center gap-4">
          <LevelMeter db={state.mic === 'on' && playing ? state.levelDb : -100} />
          <span className="font-mono text-lg tabular">{formatDuration(state.positionMs)}</span>
        </span>
      </div>

      <RoleToggle
        speaker={state.speaker}
        disabled={!started || finished || !connected}
        onChange={live.setSpeaker}
      />

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
        <LiveTranscript state={state} />
        <SuggestionPanel
          availability={state.suggestions}
          suggestion={state.suggestion}
          past={state.pastSuggestions}
          speed="1x"
          onFeedback={live.sendFeedback}
          onRendered={live.reportRendered}
        />
      </div>

      <p className="text-xs text-muted-foreground">
        {state.connection === 'open' ? 'Connected' : state.connection} · {state.playback}
        {state.micSettings && <> · {state.micSettings}</>}
      </p>
    </div>
  );
}

/** Always on screen: where the audio goes, and the rules. */
function PrivacyNotice({ provider, micOn }: { provider: string | null; micOn: boolean }) {
  return (
    <div className="border-l-2 border-signal bg-card px-5 py-4 text-sm leading-relaxed" role="note">
      <p className="font-medium">
        {micOn && (
          <span className="mr-2 inline-flex items-center gap-1 text-signal">
            <span aria-hidden="true" className="size-2 animate-pulse rounded-full bg-signal" />
            Mic on
          </span>
        )}
        Your microphone audio is streamed to Deepgram{provider ? ` (${provider})` : ''}, a
        third-party speech-to-text service, to produce the transcript.
      </p>
      <p className="mt-1 text-muted-foreground">
        Cue never stores or logs audio; only the transcript text is saved. Use only your own voice:
        no other people, no real calls, no recordings.
      </p>
    </div>
  );
}

function RoleToggle({
  speaker,
  disabled,
  onChange,
}: {
  speaker: Speaker;
  disabled: boolean;
  onChange: (s: Speaker) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-4">
      <span className="text-sm text-muted-foreground">Speaking as</span>
      <div role="radiogroup" aria-label="Speaking as" className="inline-flex border border-border">
        {(['rep', 'prospect'] as const).map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={speaker === s}
            disabled={disabled}
            onClick={() => {
              onChange(s);
            }}
            className={`px-5 py-2 font-mono text-sm uppercase tracking-wider transition-colors disabled:opacity-50 ${
              speaker === s
                ? s === 'prospect'
                  ? 'bg-signal text-background'
                  : 'bg-foreground text-background'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {ROLE[s]} <kbd className="ml-1 opacity-70">{s === 'rep' ? 'R' : 'P'}</kbd>
          </button>
        ))}
      </div>
      <span className="text-xs text-muted-foreground">Suggestions come after Prospect turns.</span>
    </div>
  );
}

function LevelMeter({ db }: { db: number }) {
  // -60 dBFS (silent) … 0 dBFS (full scale).
  const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  return (
    <span
      className="flex items-center gap-2 text-xs text-muted-foreground"
      title={`${String(Math.round(db))} dBFS`}
    >
      Level
      <span className="h-2 w-24 overflow-hidden bg-border" aria-hidden="true">
        <span
          className="block h-full bg-signal transition-[width]"
          style={{ width: `${String(pct)}%` }}
        />
      </span>
    </span>
  );
}

function LiveTranscript({ state }: { state: LiveState }) {
  const bottom = useRef<HTMLDivElement>(null);
  const interims = Object.values(state.interims).sort((a, b) => a.startMs - b.startMs);
  const lines = state.finals.length + interims.length;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' });
  }, [lines]);

  if (lines === 0) {
    return (
      <div className="border-t border-border py-10 text-muted-foreground">
        {state.playback === 'idle'
          ? 'Press Start microphone. Your words appear here as you speak.'
          : 'Listening…'}
      </div>
    );
  }
  return (
    <div className="max-h-[60vh] overflow-y-auto border-t border-border" aria-live="polite">
      {state.finals.map((f) => (
        <Line key={f.utteranceId} speaker={f.speaker} text={f.text} atMs={f.startMs} />
      ))}
      {interims.map((i) => (
        <Line key={i.key} speaker={i.speaker} text={i.text} atMs={i.startMs} interim />
      ))}
      <div ref={bottom} />
    </div>
  );
}

function Line({
  speaker,
  text,
  atMs,
  interim = false,
}: {
  speaker: Speaker;
  text: string;
  atMs: number;
  interim?: boolean;
}) {
  return (
    <div className="flex gap-6 border-b border-border py-4">
      <p className="w-24 shrink-0 font-mono text-xs uppercase leading-6 tracking-wider">
        <span className={speaker === 'prospect' ? 'text-signal' : 'text-foreground'}>
          {ROLE[speaker]}
        </span>
        <span className="block text-muted-foreground tabular">{formatDuration(atMs)}</span>
      </p>
      <p className={`text-base leading-relaxed ${interim ? 'italic text-muted-foreground' : ''}`}>
        {text}
        {interim && <span className="text-muted-foreground"> …</span>}
      </p>
    </div>
  );
}
