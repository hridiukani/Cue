import type { SuggestionTimings } from '@cue/shared';
import { z } from 'zod';
import { liveTurnEnd, type LiveTurnEnd } from '../sources/live-source';

/**
 * Summaries of live-mic measurement sessions. Every figure is split by what
 * ended the turn: endpointing (silence) or a key press (the Finalize a speaker
 * switch sends), because a key-press turn's latency includes when the person
 * pressed the key. Numbers only: no audio, no transcript or suggestion text.
 */

const nullableNumber = z.number().nullable().optional();

/** One line of live-measurements.jsonl (older lines lack the newer fields). */
export const LiveRowSchema = z.object({
  label: z.string(),
  sessionId: z.string(),
  utteranceId: z.string(),
  speaker: z.enum(['rep', 'prospect']),
  via: z.string().nullable(),
  endedBy: z.enum(['endpointing', 'key_press', 'other']).optional(),
  speechEndedAt: z.number().nullable(),
  finalAt: z.number(),
  firstInterimAt: nullableNumber,
  providerStartAt: nullableNumber,
  firstWordToInterimMs: nullableNumber,
  switchToFinalMs: nullableNumber,
});
export type LiveRow = z.infer<typeof LiveRowSchema>;

export interface LiveSuggestion {
  utteranceId: string;
  status: string;
  /** Null unless every timestamp is present (see toSuggestionTimings). */
  timings: SuggestionTimings | null;
}

export interface Stats {
  n: number;
  min: number;
  p50: number;
  p90: number;
  max: number;
}

export interface BucketSummary {
  turns: number;
  /** finalAt - speechEndedAt. */
  speechEndToFinalMs: Stats | null;
  /** First interim after the provider's first word (the rep-cancel timer's late start). */
  firstWordToInterimMs: Stats | null;
  /** Mid-turn switch to its final (key-press turns). */
  switchToFinalMs: Stats | null;
  suggestionsByStatus: Record<string, number>;
  /** client_rendered_at - speechEndedAt, and its stages, for fully timed suggestions. */
  endToEndMs: Stats | null;
  stages: {
    endpointing: Stats | null; // utterance_end - speechEndedAt
    toRequest: Stats | null; // request sent - utterance_end
    firstToken: Stats | null; // first token - request sent
    stream: Stats | null; // last token - first token
    render: Stats | null; // rendered - last token
  };
}

export interface LiveSummary {
  labels: string[];
  sessions: string[];
  buckets: Record<LiveTurnEnd, BucketSummary>;
}

/** Nearest-rank percentiles; null for no values. */
export function stats(values: readonly number[]): Stats | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
  return { n: s.length, min: s[0] ?? 0, p50: at(50), p90: at(90), max: s[s.length - 1] ?? 0 };
}

const nums = (xs: (number | null | undefined)[]): number[] =>
  xs.filter((x): x is number => typeof x === 'number');

function firstWordLag(r: LiveRow): number | null {
  if (r.firstWordToInterimMs !== undefined) return r.firstWordToInterimMs;
  // Lines written before the field existed: derive it from the same timestamps.
  return typeof r.firstInterimAt === 'number' && typeof r.providerStartAt === 'number'
    ? r.firstInterimAt - r.providerStartAt
    : null;
}

function bucket(rows: LiveRow[], byUtterance: Map<string, LiveSuggestion>): BucketSummary {
  const suggestionsByStatus: Record<string, number> = {};
  const timed: { r: LiveRow; t: SuggestionTimings; ended: number }[] = [];
  for (const r of rows) {
    const s = byUtterance.get(r.utteranceId);
    if (!s) continue;
    suggestionsByStatus[s.status] = (suggestionsByStatus[s.status] ?? 0) + 1;
    if (s.timings && r.speechEndedAt !== null)
      timed.push({ r, t: s.timings, ended: r.speechEndedAt });
  }
  return {
    turns: rows.length,
    speechEndToFinalMs: stats(
      nums(rows.map((r) => (r.speechEndedAt === null ? null : r.finalAt - r.speechEndedAt))),
    ),
    firstWordToInterimMs: stats(nums(rows.map(firstWordLag))),
    switchToFinalMs: stats(nums(rows.map((r) => r.switchToFinalMs))),
    suggestionsByStatus,
    endToEndMs: stats(timed.map(({ t, ended }) => t.rendered_in_client - ended)),
    stages: {
      endpointing: stats(timed.map(({ t, ended }) => t.utterance_end - ended)),
      toRequest: stats(timed.map(({ t }) => t.suggestion_request_sent - t.utterance_end)),
      firstToken: stats(timed.map(({ t }) => t.first_token - t.suggestion_request_sent)),
      stream: stats(timed.map(({ t }) => t.last_token - t.first_token)),
      render: stats(timed.map(({ t }) => t.rendered_in_client - t.last_token)),
    },
  };
}

export function summarizeLive(rows: LiveRow[], suggestions: LiveSuggestion[]): LiveSummary {
  const byUtterance = new Map(suggestions.map((s) => [s.utteranceId, s]));
  const groups: Record<LiveTurnEnd, LiveRow[]> = { endpointing: [], key_press: [], other: [] };
  for (const r of rows) groups[r.endedBy ?? liveTurnEnd(r.via)].push(r);
  return {
    labels: [...new Set(rows.map((r) => r.label))],
    sessions: [...new Set(rows.map((r) => r.sessionId))],
    buckets: {
      endpointing: bucket(groups.endpointing, byUtterance),
      key_press: bucket(groups.key_press, byUtterance),
      other: bucket(groups.other, byUtterance),
    },
  };
}

const BUCKET_TITLE: Record<LiveTurnEnd, string> = {
  endpointing: 'Turns ended by endpointing (silence)',
  key_press: 'Turns ended by a key press (speaker switch -> Finalize)',
  other: 'Other turns (e.g. stream closed on pause)',
};

function fmt(s: Stats | null): string {
  return s === null
    ? '-'
    : `p50 ${String(s.p50)} ms, p90 ${String(s.p90)} ms (min ${String(s.min)}, max ${String(s.max)}, n=${String(s.n)})`;
}

/** Plain-text report: the label first, then each bucket separately. */
export function formatLiveSummary(s: LiveSummary): string {
  const out = [
    `Label: ${s.labels.join('; ') || '-'}`,
    `Sessions: ${String(s.sessions.length)} (${s.sessions.map((id) => id.slice(0, 8)).join(', ')})`,
  ];
  for (const key of ['endpointing', 'key_press', 'other'] as const) {
    const b = s.buckets[key];
    if (key === 'other' && b.turns === 0) continue;
    const statuses = Object.entries(b.suggestionsByStatus)
      .map(([k, v]) => `${k} ${String(v)}`)
      .join(', ');
    out.push(
      '',
      `${BUCKET_TITLE[key]}: ${String(b.turns)} turns`,
      `  speech end -> final:       ${fmt(b.speechEndToFinalMs)}`,
      `  first word -> 1st interim: ${fmt(b.firstWordToInterimMs)}`,
      ...(key === 'key_press' ? [`  switch -> final:           ${fmt(b.switchToFinalMs)}`] : []),
      `  suggestions:               ${statuses || 'none'}`,
      `  END TO END (rendered - speech end): ${fmt(b.endToEndMs)}`,
      `    endpointing  ${fmt(b.stages.endpointing)}`,
      `    to request   ${fmt(b.stages.toRequest)}`,
      `    first token  ${fmt(b.stages.firstToken)}`,
      `    stream       ${fmt(b.stages.stream)}`,
      `    render       ${fmt(b.stages.render)}`,
    );
  }
  return out.join('\n');
}
