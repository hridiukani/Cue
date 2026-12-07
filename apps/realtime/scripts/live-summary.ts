import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDb, loadDbConfig, schema, toSuggestionTimings } from '@cue/db';
import { inArray } from 'drizzle-orm';
import { loadEnvFileIfPresent } from '../src/config';
import {
  formatLiveSummary,
  type LiveRow,
  LiveRowSchema,
  summarizeLive,
} from '../src/session/live-summary';

// Usage: pnpm --filter @cue/realtime live:summary -- [--session <id> ...] [--since <ISO time>]
// Reads data/live-mic/live-measurements.jsonl and the matching suggestion timestamps
// from the local database. Prints numbers only: no transcript or suggestion text.
const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'));
const { values } = parseArgs({
  args: argv,
  options: {
    session: { type: 'string', multiple: true },
    since: { type: 'string' },
    file: { type: 'string' },
  },
  strict: true,
});

loadEnvFileIfPresent();
const file =
  values.file ??
  fileURLToPath(new URL('../../../data/live-mic/live-measurements.jsonl', import.meta.url));
const sinceMs = values.since ? Date.parse(values.since) : null;
if (sinceMs !== null && Number.isNaN(sinceMs)) {
  console.error(`--since is not a time: ${values.since ?? ''}`);
  process.exit(1);
}

const rows: LiveRow[] = (await readFile(file, 'utf8'))
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => LiveRowSchema.parse(JSON.parse(l)))
  .filter((r) => !values.session || values.session.some((id) => r.sessionId.startsWith(id)))
  .filter((r) => sinceMs === null || r.finalAt >= sinceMs);

if (rows.length === 0) {
  console.log('No live measurements match.');
  process.exit(0);
}

const { db, close } = createDb(loadDbConfig().databaseUrl, { max: 1 });
try {
  const found = await db
    .select({
      utteranceId: schema.suggestions.utteranceId,
      status: schema.suggestions.status,
      utteranceEndAt: schema.suggestions.utteranceEndAt,
      requestSentAt: schema.suggestions.requestSentAt,
      firstTokenAt: schema.suggestions.firstTokenAt,
      lastTokenAt: schema.suggestions.lastTokenAt,
      clientRenderedAt: schema.suggestions.clientRenderedAt,
    })
    .from(schema.suggestions)
    .where(
      inArray(
        schema.suggestions.utteranceId,
        rows.map((r) => r.utteranceId),
      ),
    );
  const suggestions = found.map((s) => ({
    utteranceId: s.utteranceId,
    status: s.status,
    timings: toSuggestionTimings(s),
  }));
  console.log(formatLiveSummary(summarizeLive(rows, suggestions)));
} finally {
  await close();
}
