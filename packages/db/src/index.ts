// App-facing entry. Bundled into apps/web, so nothing here may touch the file
// system. Node-only code (migrations, seed, .env loading, test DBs) is imported
// by path from scripts/ and test/, or via the `@cue/db/testing` subpath.
export { createDb, type CreateDbOptions, type Db } from './client';
export { loadDbConfig, type DbConfig } from './config';
export * as schema from './schema';
export { toSuggestionTimings, type SuggestionTimestampColumns } from './timings';
export {
  EmailAlreadyLinkedError,
  findOrCreateOAuthUser,
  getSessionUser,
  type OAuthIdentity,
} from './repositories/users';
export { getPgError, PG_ERROR, type PgErrorInfo } from './errors';
export {
  createPlaybook,
  deletePlaybook,
  getPlaybook,
  listPlaybooks,
  updatePlaybook,
  type DeletePlaybookResult,
  type PlaybookListItem,
} from './repositories/playbooks';
export type { Playbook } from './schema';
export {
  findRecordingByExternalId,
  getRecording,
  getRecordingAudio,
  getRecordingUtterances,
  listDatasets,
  listRecordingRefs,
  listRecordings,
  upsertDataset,
  upsertRecording,
  upsertRecordingAudio,
  type DatasetInput,
  type RecordingAudioInfo,
  type RecordingAudioInput,
  type RecordingDetail,
  type RecordingFilters,
  type RecordingInput,
  type RecordingListItem,
  type RecordingRef,
} from './repositories/recordings';
export {
  appendSessionUtterance,
  createLiveSession,
  createReplaySession,
  endIdleSessions,
  endSession,
  getSession,
  listSessionUtterances,
  updateSessionPosition,
  type SessionUtterance,
  type SessionMode,
  type SessionUtteranceInput,
} from './repositories/sessions';
export type { Call, Dataset, Recording } from './schema';
export {
  createSuggestion,
  finishSuggestion,
  getSuggestion,
  LATENCY_MAX_ROWS,
  listSuggestionTimings,
  recordSkippedSuggestion,
  setSuggestionFeedback,
  setSuggestionRendered,
  type NewSuggestionInput,
  type SuggestionOutcome,
  type SuggestionTimingRow,
} from './repositories/suggestions';
