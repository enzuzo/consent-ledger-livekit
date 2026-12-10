import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import {
  confirmationSchema,
  nonblank,
  scopeSchema,
  submissionSchema,
  type ConsentScope,
  type ConsentSubmission,
} from '../consent/model.js';
import {
  checkedInput as checked,
  confirmationColumns,
  currentFilterSchema,
  receiptFilterSchema,
  receiptFromRow,
  submissionFromRow,
  type ConsentReceipt,
  type ReceiptConsentStore,
} from '../consent/receipts.js';
import {
  DrizzleStoreError,
  attempt,
  checkedDatabase,
  type DrizzleSqliteDatabase,
  type DrizzleStoreOptions,
} from './database.js';
import { sqliteNow, type SqliteTables } from './sqlite-schema.js';

export type DrizzleConsentStoreOptions = DrizzleStoreOptions;

/** The consent store createDrizzleConsentStore returns, with receipt references for follow-up. */
export type DrizzleConsentStore = ReceiptConsentStore;

type Owner = { customerId: string; ledgerId: string };

// The validated inputs every dialect works from.
type Install = {
  submissionId: string;
  scope: ConsentScope;
  noticeVersion: string;
  revision: number;
  choice: ConsentSubmission['decision']['choice'];
  source: ConsentSubmission['source'];
  status: ConsentSubmission['confirmation']['status'];
  recordId: string | null;
};
type Settle = { scope: ConsentScope; submissionId: string; status: Install['status']; recordId: string | null };
type ReceiptQuery = { sessionId?: string; participantId?: string; unresolved: boolean };

/** One dialect's statements. Each method is atomic: a write that touches two tables runs in one transaction. */
type ConsentStatements = {
  get(scope: ConsentScope): Promise<Record<string, unknown>[]>;
  install(input: Install): Promise<boolean>;
  settle(input: Settle): Promise<boolean>;
  deleteSession(sessionId: string): Promise<void>;
  listCurrent(purposeId: string | undefined): Promise<Record<string, unknown>[]>;
  listReceipts(query: ReceiptQuery): Promise<Record<string, unknown>[]>;
};

function sqliteStatements(db: DrizzleSqliteDatabase, tables: SqliteTables, owner: Owner): ConsentStatements {
  const { consentDecisions: d, consentReceipts: r } = tables;
  const ownDecision = and(eq(d.customerId, owner.customerId), eq(d.ledgerId, owner.ledgerId));
  const ownReceipt = and(eq(r.customerId, owner.customerId), eq(r.ledgerId, owner.ledgerId));
  const decisionIn = (scope: ConsentScope) => and(ownDecision, eq(d.sessionId, scope.sessionId),
    eq(d.participantId, scope.participantId), eq(d.purposeId, scope.purposeId));
  const decisionColumns = {
    submission_id: d.submissionId, session_id: d.sessionId, participant_id: d.participantId, purpose_id: d.purposeId,
    notice_version: d.noticeVersion, revision: sql<string>`CAST(${d.revision} AS TEXT)`, choice: d.choice, source: d.source,
    confirmation_status: d.confirmationStatus, record_id: d.recordId,
  };

  // better-sqlite3 runs a transaction synchronously, so nothing else can interleave in this process.
  // BEGIN IMMEDIATE takes SQLite's single write lock before the first read, so another connection to
  // the same file waits for it (or reports SQLITE_BUSY, which attempt() retries) instead of failing
  // part way through.
  const immediate = { behavior: 'immediate' } as const;

  return {
    get: async (scope) => db.select(decisionColumns).from(d).where(decisionIn(scope)).all(),

    install: async (input) => db.transaction((tx) => {
      const installed = tx.insert(d).values({
        customerId: owner.customerId, ledgerId: owner.ledgerId, ...input.scope,
        submissionId: input.submissionId, noticeVersion: input.noticeVersion, revision: input.revision,
        choice: input.choice, source: input.source, confirmationStatus: input.status, recordId: input.recordId,
      }).onConflictDoUpdate({
        target: [d.customerId, d.ledgerId, d.sessionId, d.participantId, d.purposeId],
        set: {
          submissionId: sql`excluded.submission_id`, noticeVersion: sql`excluded.notice_version`,
          revision: sql`excluded.revision`, choice: sql`excluded.choice`, source: sql`excluded.source`,
          confirmationStatus: sql`excluded.confirmation_status`, recordId: sql`excluded.record_id`, updatedAt: sqliteNow,
        },
        setWhere: sql`${d.revision} < excluded.revision`,
      }).returning({ submissionId: d.submissionId }).all();
      if (installed.length !== 1) return false;
      tx.insert(r).values({
        customerId: owner.customerId, ledgerId: owner.ledgerId, ...input.scope, submissionId: input.submissionId,
        confirmationStatus: input.status, recordId: input.recordId, choice: input.choice, noticeVersion: input.noticeVersion,
      }).run();
      return true;
    }, immediate),

    settle: async (input) => db.transaction((tx) => {
      tx.update(r).set(receiptSettlement(input)).where(and(ownReceipt, eq(r.submissionId, input.submissionId),
        eq(r.sessionId, input.scope.sessionId), eq(r.participantId, input.scope.participantId),
        eq(r.purposeId, input.scope.purposeId), eq(r.confirmationStatus, 'pending'))).run();
      const settled = tx.update(d).set({ confirmationStatus: input.status, recordId: input.recordId, updatedAt: sqliteNow })
        .where(and(decisionIn(input.scope), eq(d.submissionId, input.submissionId), eq(d.confirmationStatus, 'pending')))
        .returning({ submissionId: d.submissionId }).all();
      return settled.length === 1;
    }, immediate),

    deleteSession: async (sessionId) => { db.delete(d).where(and(ownDecision, eq(d.sessionId, sessionId))).run(); },

    listCurrent: async (purposeId) => db.select(decisionColumns).from(d)
      .where(and(ownDecision, purposeId === undefined ? undefined : eq(d.purposeId, purposeId)))
      .orderBy(asc(d.sessionId), asc(d.participantId), asc(d.purposeId)).all(),

    // Timestamps have millisecond precision here, so receipts created in the same millisecond keep
    // the order they were inserted in (SQLite's rowid).
    listReceipts: async (query) => db.select({
      submission_id: r.submissionId, session_id: r.sessionId, participant_id: r.participantId, purpose_id: r.purposeId,
      confirmation_status: r.confirmationStatus, record_id: r.recordId, choice: r.choice, notice_version: r.noticeVersion,
      created_at: r.createdAt,
    }).from(r)
      .where(receiptFilter(r, ownReceipt, query)).orderBy(asc(r.createdAt), sql`rowid`).all(),
  };
}

function receiptFilter(
  r: SqliteTables['consentReceipts'],
  own: SQL | undefined,
  query: ReceiptQuery,
): SQL | undefined {
  return and(
    own,
    query.sessionId === undefined ? undefined : eq(r.sessionId, query.sessionId),
    query.participantId === undefined ? undefined : eq(r.participantId, query.participantId),
    query.unresolved ? sql`${r.confirmationStatus} <> 'confirmed'` : undefined,
  );
}

// A record ID, once known, is kept; a confirmed receipt keeps only the reference, because Ledger holds the decision.
function receiptSettlement(input: Settle) {
  return {
    confirmationStatus: input.status,
    ...(input.recordId === null ? {} : { recordId: input.recordId }),
    ...(input.status === 'confirmed' ? { choice: null, noticeVersion: null } : {}),
  };
}

/**
 * Keeps current decisions and receipt references in your SQLite database through Drizzle. Every
 * statement is limited to the configured
 * customer and ledger. Writes that touch two tables (install and settle) run in one transaction, and
 * nothing else does I/O inside it: the integration contacts Ledger only between store calls.
 */
export function createDrizzleConsentStore(options: DrizzleConsentStoreOptions): DrizzleConsentStore {
  const database = checkedDatabase(options, 'Drizzle consent store');
  const { dialect, customerId, ledgerId } = database;
  const statements = sqliteStatements(database.db, database.tables, { customerId, ledgerId });
  const run = <T>(work: () => Promise<T>) => attempt(dialect, work);

  function submissionFrom(row: Record<string, unknown>): ConsentSubmission {
    const submission = submissionFromRow(row);
    if (!submission) throw new DrizzleStoreError('Drizzle consent store read an invalid decision row.', dialect);
    return submission;
  }

  function receiptFrom(row: Record<string, unknown>): ConsentReceipt {
    const receipt = receiptFromRow(row);
    if (!receipt) throw new DrizzleStoreError('Drizzle consent store read an invalid receipt row.', dialect);
    return receipt;
  }

  return {
    async get(input) {
      const scope = checked(scopeSchema, input, 'Invalid consent scope.');
      const rows = await run(() => statements.get(scope));
      return rows.length === 0 ? undefined : submissionFrom(rows[0]);
    },

    async install(next) {
      const { submissionId, decision, source, confirmation } = checked(submissionSchema, next, 'Invalid consent submission.');
      const [status, recordId] = confirmationColumns(confirmation);
      const { sessionId, participantId, purposeId, noticeVersion, revision, choice } = decision;
      return run(() => statements.install({
        submissionId, scope: { sessionId, participantId, purposeId }, noticeVersion, revision, choice, source, status, recordId,
      }));
    },

    async settle(input, id, update) {
      const scope = checked(scopeSchema, input, 'Invalid consent scope.');
      const submissionId = checked(nonblank, id, 'Invalid submissionId.');
      const [status, recordId] = confirmationColumns(checked(confirmationSchema, update, 'Invalid confirmation.'));
      return run(() => statements.settle({ scope, submissionId, status, recordId }));
    },

    async deleteSession(sessionId) {
      const id = checked(nonblank, sessionId, 'Invalid sessionId.');
      await run(() => statements.deleteSession(id));
    },

    async listCurrent(filter = {}) {
      const { purposeId } = checked(currentFilterSchema, filter, 'Invalid filter. Supply an optional purposeId.');
      return (await run(() => statements.listCurrent(purposeId))).map(submissionFrom);
    },

    async listReceipts(filter) {
      const { sessionId, participantId, unresolved } = checked(receiptFilterSchema, filter,
        'Invalid filter. Supply a sessionId, a participantId, or unresolved: true.');
      const rows = await run(() => statements.listReceipts({ sessionId, participantId, unresolved: unresolved === true }));
      return rows.map(receiptFrom);
    },
  };
}
