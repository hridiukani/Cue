import { listPlaybooks } from '@cue/db';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { publicConfig, serverConfig } from '@/config';
import { getDb } from '@/server/db';
import { requireUser } from '@/server/session';
import { LiveCall } from './live-call';

export const metadata: Metadata = { title: 'Live mic · Cue' };

/**
 * Live microphone mode: local development only (CUE_LIVE_MIC=on, refused in
 * production and on Vercel). With the flag off this page doesn't exist.
 */
export default async function LivePage() {
  const user = await requireUser();
  if (!serverConfig().liveMic) notFound();
  const playbooks = await listPlaybooks(getDb(), user.id);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-serif text-4xl leading-tight tracking-tight sm:text-5xl">Live mic</h1>
        <p className="mt-3 text-muted-foreground">
          Speak both sides of a practice call. Switch roles with <kbd className="font-mono">R</kbd>{' '}
          (rep) and <kbd className="font-mono">P</kbd> (prospect); the coach suggests a line after
          each prospect turn.
        </p>
      </div>
      <LiveCall
        playbooks={playbooks.map((p) => ({ id: p.id, name: p.name }))}
        wsUrl={`${publicConfig.realtimeUrl.replace(/\/$/, '')}/ws`}
      />
    </div>
  );
}
