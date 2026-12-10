import { z } from 'zod';
import { nonblank } from '../consent/model.js';

// consent-ledger-livekit/drizzle loads this module, so it must not import livekit-server-sdk,
// not even its types: the LiveKit peer dependency is optional.

/** The room name is the consent sessionId; the participant identity is the participantId. */
export type RecordingTarget = { room: string; participantId: string };

/** LiveKit's egress status, as stored. `unrecognized` may still be capturing. */
export type RecordingJobStatus =
  | 'starting'
  | 'active'
  | 'ending'
  | 'complete'
  | 'failed'
  | 'aborted'
  | 'limit_reached'
  | 'unrecognized';

/** One LiveKit participant egress: who it records, where the file goes, and how far it got. */
export type RecordingJob = RecordingTarget & {
  /** LiveKit's egress ID. */
  egressId: string;
  purposeId: string;
  /**
   * The file name LiveKit was asked to write, as for a start record's requestedPath. An aborted
   * or failed egress may have written nothing.
   */
  requestedPath?: string;
  /** The file LiveKit reported writing, once it reports one. */
  storageReference?: string;
  status: RecordingJobStatus;
  /** The integration decided this recording must stop. Never cleared once set. */
  stopRequested: boolean;
};

/** A participant recording start, saved before LiveKit is asked to start it. */
export type RecordingStartIntent = RecordingTarget & {
  /** The ID output() received for this recording, from which the file name is built. */
  recordingId: string;
  purposeId: string;
  /**
   * The file name LiveKit is asked to write, if the output has one: the file path, else the segment
   * playlist name or filename prefix, else the image filename prefix. Never a stream URL. LiveKit's
   * egress list echoes it.
   */
  requestedPath?: string;
  /** When the start was requested: ISO 8601 UTC with milliseconds, as Date.toISOString() gives it. */
  requestedAt: string;
};

/** How a requested start turned out. */
export type RecordingStartResolution =
  /** LiveKit created this egress for it, whatever the egress's status is now. */
  | { outcome: 'started'; egressId: string }
  /** LiveKit was never asked, or no egress with its requested file name appeared in LiveKit's list within the grace period. */
  | { outcome: 'not-started' }
  /**
   * Closed without proof either way: it had no file name to match, and once its grace period was
   * over nothing of the participant was capturing or finalizing. It may have created an egress that
   * has since ended. It no longer blocks new starts, but an automatic start is not made again after it.
   */
  | { outcome: 'unmatched' };

/** A start and its outcome. It stays requested until LiveKit's egress list or the grace period resolves it. */
export type RecordingStart = RecordingStartIntent & ({ outcome: 'requested' } | RecordingStartResolution);

/**
 * Recording-job storage. Saving merges into the stored job: its status never
 * moves backwards, stopRequested is never cleared, and the first path and file
 * reported are kept, so reports that arrive late or out of order (a slow list,
 * a retried webhook, another instance) cannot undo progress.
 *
 * It also keeps start records: each participant egress start is saved before
 * LiveKit is asked, so a start whose answer was lost can still be found.
 */
export interface RecordingJobStore {
  save(job: RecordingJob): Promise<void>;
  /** Jobs that may still be capturing or finalizing, oldest first. */
  listUnfinished(filter?: { purposeId?: string }): Promise<RecordingJob[]>;
  /** Jobs for a meeting, oldest first. */
  list(filter: { room: string; participantId?: string }): Promise<RecordingJob[]>;
  /**
   * Saves a start as requested. Returns false and saves nothing when its recordingId exists or
   * another start for the same participant in the same room is still requested, so instances
   * sharing the store never have two unresolved starts for one participant.
   */
  saveStart(start: RecordingStartIntent): Promise<boolean>;
  /** Records how a requested start turned out. Only a requested start changes, so the first outcome stays. */
  resolveStart(recordingId: string, resolution: RecordingStartResolution): Promise<boolean>;
  /** Starts still requested, oldest request first. */
  listUnresolvedStarts(filter?: { purposeId?: string }): Promise<RecordingStart[]>;
  /** Starts in a meeting, whatever their outcome, oldest request first. */
  listStarts(filter: { room: string; participantId?: string }): Promise<RecordingStart[]>;
}

export const START_OUTCOMES = ['requested', 'started', 'not-started', 'unmatched'] as const satisfies readonly RecordingStart['outcome'][];

export const JOB_STATUSES = [
  'starting', 'active', 'ending', 'complete', 'failed', 'aborted', 'limit_reached', 'unrecognized',
] as const satisfies readonly RecordingJobStatus[];

/** How far each status is along; the SQLite store uses the same ranks. */
export const JOB_STATUS_RANK: Record<RecordingJobStatus, number> = {
  starting: 0,
  active: 1,
  unrecognized: 1,
  ending: 2,
  complete: 3,
  failed: 3,
  aborted: 3,
  limit_reached: 3,
};
export const FINISHED_RANK = 3;
export const UNFINISHED_STATUSES = JOB_STATUSES.filter((status) => JOB_STATUS_RANK[status] < FINISHED_RANK);

export const jobSchema = z.strictObject({
  room: nonblank,
  participantId: nonblank,
  egressId: nonblank,
  purposeId: nonblank,
  requestedPath: nonblank.optional(),
  storageReference: nonblank.optional(),
  status: z.enum(JOB_STATUSES),
  stopRequested: z.boolean(),
});
const unfinishedFilterSchema = z.strictObject({ purposeId: nonblank.optional() });
const jobFilterSchema = z.strictObject({ room: nonblank, participantId: nonblank.optional() });

const startIntentSchema = z.strictObject({
  room: nonblank,
  participantId: nonblank,
  recordingId: z.uuid(),
  purposeId: nonblank,
  requestedPath: nonblank.optional(),
  requestedAt: z.iso.datetime({ precision: 3 }),
});
const startedSchema = z.strictObject({ outcome: z.literal('started'), egressId: nonblank });
const notStartedSchema = z.strictObject({ outcome: z.literal('not-started') });
const unmatchedSchema = z.strictObject({ outcome: z.literal('unmatched') });
const resolutionSchema = z.discriminatedUnion('outcome', [startedSchema, notStartedSchema, unmatchedSchema]);
export const startSchema = z.discriminatedUnion('outcome', [
  startIntentSchema.extend({ outcome: z.literal('requested') }),
  startIntentSchema.extend(startedSchema.shape),
  startIntentSchema.extend(notStartedSchema.shape),
  startIntentSchema.extend(unmatchedSchema.shape),
]);

export function isUnfinished(job: RecordingJob): boolean {
  return JOB_STATUS_RANK[job.status] < FINISHED_RANK;
}

/**
 * The object key of a finished recording, or undefined when there is no file to retrieve. Only a
 * `complete` job has one: LiveKit reports `complete` after the upload finished, and a failed,
 * aborted, or limit-reached egress may have written nothing or part of a file. The file LiveKit
 * reported is preferred; the requested path is used only when a complete job has no report.
 *
 * This says where the file is, not who may read it: authorize the person asking before looking
 * the job up, and build the link with your storage provider's own SDK.
 */
export function recordingFile(job: RecordingJob): string | undefined {
  if (job?.status !== 'complete') return undefined;
  return job.storageReference ?? job.requestedPath;
}

/**
 * The stored job after a save. A later status replaces an earlier one; an equal
 * one replaces it only before the job has finished. The first requested path and
 * the first reported file are kept. Room, participant, and purpose keep their first values.
 */
export function mergeJob(stored: RecordingJob | undefined, update: RecordingJob): RecordingJob {
  if (!stored) return { ...update };
  const before = JOB_STATUS_RANK[stored.status];
  const after = JOB_STATUS_RANK[update.status];
  const advances = after > before || (after === before && before < FINISHED_RANK);
  const requestedPath = stored.requestedPath ?? update.requestedPath;
  const storageReference = stored.storageReference ?? update.storageReference;
  return {
    ...stored,
    ...(requestedPath === undefined ? {} : { requestedPath }),
    ...(storageReference === undefined ? {} : { storageReference }),
    status: advances ? update.status : stored.status,
    stopRequested: stored.stopRequested || update.stopRequested,
  };
}

function checked<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TypeError(message);
  return result.data;
}

export function checkedJob(job: unknown): RecordingJob {
  return checked(jobSchema, job, 'Invalid recording job.');
}

export function checkedUnfinishedFilter(filter: unknown): { purposeId?: string } {
  return checked(unfinishedFilterSchema, filter, 'Invalid filter. Supply an optional purposeId.');
}

export function checkedJobFilter(filter: unknown): { room: string; participantId?: string } {
  return checked(jobFilterSchema, filter, 'Invalid filter. Supply a room and an optional participantId.');
}

// An optional field given as undefined is dropped, so every store returns the same shape.
export function checkedStartIntent(start: unknown): RecordingStartIntent {
  const { requestedPath, ...rest } = checked(startIntentSchema, start, 'Invalid recording start.');
  return requestedPath === undefined ? rest : { ...rest, requestedPath };
}

export function checkedStartResolution(recordingId: unknown, resolution: unknown): [string, RecordingStartResolution] {
  return [
    checked(z.uuid(), recordingId, 'Invalid recordingId.'),
    checked(resolutionSchema, resolution, 'Invalid start resolution. Supply started with an egressId, not-started, or unmatched.'),
  ];
}

// Oldest request first; ties in the order of their IDs, as the SQLite store sorts them.
function byRequest(a: RecordingStart, b: RecordingStart): number {
  if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? -1 : 1;
  return a.recordingId < b.recordingId ? -1 : a.recordingId > b.recordingId ? 1 : 0;
}

/** The start-record part of a job store, which is all a recording controller needs without one. */
export type RecordingStartStore = Pick<RecordingJobStore, 'saveStart' | 'resolveStart' | 'listUnresolvedStarts' | 'listStarts'>;

// Start records in memory. With a retention, saving a start first drops resolved records requested
// longer ago than that.
function memoryStarts(retainResolvedMs?: number): RecordingStartStore & { forgetRoom(room: string): void } {
  const starts = new Map<string, RecordingStart>();

  return {
    async saveStart(input) {
      const start = checkedStartIntent(input);
      if (retainResolvedMs !== undefined) {
        const cutoff = Date.now() - retainResolvedMs;
        for (const [recordingId, stored] of starts) {
          if (stored.outcome !== 'requested' && Date.parse(stored.requestedAt) < cutoff) starts.delete(recordingId);
        }
      }
      const unresolved = [...starts.values()].some((stored) => stored.outcome === 'requested' &&
        stored.room === start.room && stored.participantId === start.participantId);
      if (starts.has(start.recordingId) || unresolved) return false;
      starts.set(start.recordingId, { ...start, outcome: 'requested' });
      return true;
    },

    async resolveStart(id, input) {
      const [recordingId, resolution] = checkedStartResolution(id, input);
      const stored = starts.get(recordingId);
      if (stored?.outcome !== 'requested') return false;
      const { outcome: _, ...intent } = stored;
      starts.set(recordingId, { ...intent, ...resolution });
      return true;
    },

    async listUnresolvedStarts(filter = {}) {
      const { purposeId } = checkedUnfinishedFilter(filter);
      return [...starts.values()]
        .filter((start) => start.outcome === 'requested' && (purposeId === undefined || start.purposeId === purposeId))
        .sort(byRequest)
        .map((start) => ({ ...start }));
    },

    async listStarts(filter) {
      const { room, participantId } = checkedJobFilter(filter);
      return [...starts.values()]
        .filter((start) => start.room === room && (participantId === undefined || start.participantId === participantId))
        .sort(byRequest)
        .map((start) => ({ ...start }));
    },

    forgetRoom(room) {
      for (const [recordingId, start] of starts) if (start.room === room) starts.delete(recordingId);
    },
  };
}

// How long the controller's own start store keeps a resolved start after its request.
const CONTROLLER_START_RETENTION_MS = 3_600_000;

/**
 * The start records a recording controller keeps when it has no job store, in its own process.
 * Saving a start drops resolved starts requested more than an hour earlier, and forgetRoom drops a
 * finished room's starts, so a long-running process does not keep every start it ever made. Not
 * exported from consent-ledger-livekit/livekit.
 */
export function createControllerStartStore(): RecordingStartStore & { forgetRoom(room: string): void } {
  return memoryStarts(CONTROLLER_START_RETENTION_MS);
}

/** Process-local job store: each instance starts empty and loses state on restart. */
export function createMemoryRecordingJobStore(): RecordingJobStore {
  const jobs = new Map<string, RecordingJob>();
  const { saveStart, resolveStart, listUnresolvedStarts, listStarts } = memoryStarts();

  return {
    async save(input) {
      const job = checkedJob(input);
      jobs.set(job.egressId, mergeJob(jobs.get(job.egressId), job));
    },

    async listUnfinished(filter = {}) {
      const { purposeId } = checkedUnfinishedFilter(filter);
      return [...jobs.values()]
        .filter((job) => isUnfinished(job) && (purposeId === undefined || job.purposeId === purposeId))
        .map((job) => ({ ...job }));
    },

    async list(filter) {
      const { room, participantId } = checkedJobFilter(filter);
      return [...jobs.values()]
        .filter((job) => job.room === room && (participantId === undefined || job.participantId === participantId))
        .map((job) => ({ ...job }));
    },

    saveStart,
    resolveStart,
    listUnresolvedStarts,
    listStarts,
  };
}
