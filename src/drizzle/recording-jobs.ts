import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  FINISHED_RANK,
  JOB_STATUSES,
  JOB_STATUS_RANK,
  UNFINISHED_STATUSES,
  checkedJob,
  checkedJobFilter,
  checkedStartIntent,
  checkedStartResolution,
  checkedUnfinishedFilter,
  jobSchema,
  startSchema,
  type RecordingJob,
  type RecordingJobStore,
  type RecordingStart,
  type RecordingStartIntent,
  type RecordingStartResolution,
} from '../livekit/jobs.js';
import {
  DrizzleStoreError,
  attempt,
  checkedDatabase,
  type DrizzleSqliteDatabase,
  type DrizzleStoreOptions,
} from './database.js';
import { sqliteNow, type SqliteTables } from './sqlite-schema.js';

export type DrizzleRecordingJobStoreOptions = DrizzleStoreOptions;

type Owner = { customerId: string; ledgerId: string };
type Rows = Promise<Record<string, unknown>[]>;
type Target = { room: string; participantId?: string };

/** One dialect's statements. Every method is a single statement, so each is atomic. */
type JobStatements = {
  save(job: RecordingJob): Promise<void>;
  listUnfinished(purposeId: string | undefined): Rows;
  list(target: Target): Rows;
  saveStart(start: RecordingStartIntent): Promise<boolean>;
  resolveStart(recordingId: string, resolution: RecordingStartResolution): Promise<boolean>;
  listUnresolvedStarts(purposeId: string | undefined): Rows;
  listStarts(target: Target): Rows;
};

// The same ranks as the memory store, so every store merges reports identically.
const RANK_CASES = sql.raw(JOB_STATUSES.map((status) => `WHEN '${status}' THEN ${JOB_STATUS_RANK[status]}`).join(' '));
const rankOf = (status: SQL) => sql`(CASE ${status} ${RANK_CASES} END)`;

/**
 * The upsert that merges a report into the stored job, as mergeJob does. SET expressions all read the
 * row as it was before this update. A report for another customer's egress (a misrouted webhook)
 * changes nothing.
 */
function mergeSet(j: SqliteTables['recordingJobs'], now: SQL) {
  const stored = rankOf(sql`${j.status}`);
  const incoming = rankOf(sql`excluded.status`);
  const finished = sql.raw(String(FINISHED_RANK));
  return {
    set: {
      status: sql`CASE WHEN ${incoming} > ${stored} OR (${incoming} = ${stored} AND ${stored} < ${finished})
        THEN excluded.status ELSE ${j.status} END`,
      requestedPath: sql`COALESCE(${j.requestedPath}, excluded.requested_path)`,
      storageReference: sql`COALESCE(${j.storageReference}, excluded.storage_reference)`,
      stopRequested: sql`${j.stopRequested} OR excluded.stop_requested`,
      updatedAt: now,
    },
    setWhere: sql`${j.customerId} = excluded.customer_id AND ${j.ledgerId} = excluded.ledger_id`,
  };
}

function jobValues(owner: Owner, job: RecordingJob) {
  return {
    customerId: owner.customerId, ledgerId: owner.ledgerId, egressId: job.egressId, sessionId: job.room,
    participantId: job.participantId, purposeId: job.purposeId, requestedPath: job.requestedPath ?? null,
    storageReference: job.storageReference ?? null, status: job.status, stopRequested: job.stopRequested,
  };
}

function startValues(owner: Owner, start: RecordingStartIntent) {
  return {
    customerId: owner.customerId, ledgerId: owner.ledgerId, recordingId: start.recordingId, sessionId: start.room,
    participantId: start.participantId, purposeId: start.purposeId, requestedPath: start.requestedPath ?? null,
    requestedAt: start.requestedAt, outcome: 'requested' as const,
  };
}

function sqliteStatements(db: DrizzleSqliteDatabase, tables: SqliteTables, owner: Owner): JobStatements {
  const { recordingJobs: j, recordingStarts: s } = tables;
  const ownJob = and(eq(j.customerId, owner.customerId), eq(j.ledgerId, owner.ledgerId));
  const ownStart = and(eq(s.customerId, owner.customerId), eq(s.ledgerId, owner.ledgerId));
  const jobColumns = {
    egress_id: j.egressId, session_id: j.sessionId, participant_id: j.participantId, purpose_id: j.purposeId,
    requested_path: j.requestedPath, storage_reference: j.storageReference, status: j.status, stop_requested: j.stopRequested,
  };
  // requested_at is stored as the ISO 8601 text it was saved as, so it reads back unchanged.
  const startColumns = {
    recording_id: s.recordingId, session_id: s.sessionId, participant_id: s.participantId, purpose_id: s.purposeId,
    requested_path: s.requestedPath, outcome: s.outcome, egress_id: s.egressId, requested_at: s.requestedAt,
  };
  // Text compares bytewise in SQLite. Jobs created in the same millisecond keep their insertion order.
  const jobOrder = [asc(j.createdAt), sql`rowid`];
  const startOrder = [asc(s.requestedAt), asc(s.recordingId)];

  return {
    save: async (job) => {
      db.insert(j).values(jobValues(owner, job)).onConflictDoUpdate({ target: j.egressId, ...mergeSet(j, sqliteNow) }).run();
    },
    listUnfinished: async (purposeId) => db.select(jobColumns).from(j)
      .where(and(ownJob, inArray(j.status, UNFINISHED_STATUSES), purposeId === undefined ? undefined : eq(j.purposeId, purposeId)))
      .orderBy(...jobOrder).all(),
    list: async ({ room, participantId }) => db.select(jobColumns).from(j)
      .where(and(ownJob, eq(j.sessionId, room), participantId === undefined ? undefined : eq(j.participantId, participantId)))
      .orderBy(...jobOrder).all(),
    saveStart: async (start) => db.insert(s).values(startValues(owner, start)).onConflictDoNothing()
      .returning({ recordingId: s.recordingId }).all().length === 1,
    resolveStart: async (recordingId, resolution) => db.update(s)
      .set({ outcome: resolution.outcome, egressId: resolution.outcome === 'started' ? resolution.egressId : null, updatedAt: sqliteNow })
      .where(and(ownStart, eq(s.recordingId, recordingId), eq(s.outcome, 'requested')))
      .returning({ recordingId: s.recordingId }).all().length === 1,
    listUnresolvedStarts: async (purposeId) => db.select(startColumns).from(s)
      .where(and(ownStart, eq(s.outcome, 'requested'), purposeId === undefined ? undefined : eq(s.purposeId, purposeId)))
      .orderBy(...startOrder).all(),
    listStarts: async ({ room, participantId }) => db.select(startColumns).from(s)
      .where(and(ownStart, eq(s.sessionId, room), participantId === undefined ? undefined : eq(s.participantId, participantId)))
      .orderBy(...startOrder).all(),
  };
}

const optional = (key: string, value: unknown) => (value === null || value === undefined ? {} : { [key]: value });

/**
 * Keeps recording jobs and start records in your SQLite database through Drizzle. Saving a job is one statement that
 * merges into the stored row, so concurrent reports cannot move a job's status backwards, clear its
 * stop request, or replace its first path or file, and a unique index keeps at most one unresolved
 * start per participant and room. It reads and changes only its customer's and ledger's rows.
 */
export function createDrizzleRecordingJobStore(options: DrizzleRecordingJobStoreOptions): RecordingJobStore {
  const database = checkedDatabase(options, 'Drizzle recording job store');
  const { dialect, customerId, ledgerId } = database;
  const statements = sqliteStatements(database.db, database.tables, { customerId, ledgerId });
  const run = <T>(work: () => Promise<T>) => attempt(dialect, work);

  function jobFrom(row: Record<string, unknown>): RecordingJob {
    const checked = jobSchema.safeParse({
      room: row.session_id,
      participantId: row.participant_id,
      egressId: row.egress_id,
      purposeId: row.purpose_id,
      ...optional('requestedPath', row.requested_path),
      ...optional('storageReference', row.storage_reference),
      status: row.status,
      stopRequested: row.stop_requested,
    });
    if (!checked.success) throw new DrizzleStoreError('Drizzle recording job store read an invalid row.', dialect);
    return checked.data;
  }

  function startFrom(row: Record<string, unknown>): RecordingStart {
    const checked = startSchema.safeParse({
      room: row.session_id,
      participantId: row.participant_id,
      recordingId: row.recording_id,
      purposeId: row.purpose_id,
      ...optional('requestedPath', row.requested_path),
      requestedAt: row.requested_at,
      outcome: row.outcome,
      ...optional('egressId', row.egress_id),
    });
    if (!checked.success) throw new DrizzleStoreError('Drizzle recording job store read an invalid start row.', dialect);
    return checked.data;
  }

  return {
    async save(input) {
      const job = checkedJob(input);
      await run(() => statements.save(job));
    },

    async listUnfinished(filter = {}) {
      const { purposeId } = checkedUnfinishedFilter(filter);
      return (await run(() => statements.listUnfinished(purposeId))).map(jobFrom);
    },

    async list(filter) {
      const target = checkedJobFilter(filter);
      return (await run(() => statements.list(target))).map(jobFrom);
    },

    async saveStart(input) {
      const start = checkedStartIntent(input);
      return run(() => statements.saveStart(start));
    },

    async resolveStart(id, input) {
      const [recordingId, resolution] = checkedStartResolution(id, input);
      return run(() => statements.resolveStart(recordingId, resolution));
    },

    async listUnresolvedStarts(filter = {}) {
      const { purposeId } = checkedUnfinishedFilter(filter);
      return (await run(() => statements.listUnresolvedStarts(purposeId))).map(startFrom);
    },

    async listStarts(filter) {
      const target = checkedJobFilter(filter);
      return (await run(() => statements.listStarts(target))).map(startFrom);
    },
  };
}
