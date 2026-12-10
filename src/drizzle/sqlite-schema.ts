import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { JOB_STATUSES, START_OUTCOMES, UNFINISHED_STATUSES } from '../livekit/jobs.js';

// SQLite has no uuid, timestamptz, or boolean type, so the same information is stored as:
// - ledger_id: text holding a lowercase UUID, which a CHECK enforces, so one ledger has one spelling.
// - timestamps: ISO 8601 UTC text with milliseconds (2026-11-20T09:30:00.123Z), which sorts in time order.
// - stop_requested: integer 0 or 1.
// - revision: a 64-bit integer, checked to be an integer, since SQLite would otherwise store any type.
// Constraint and index predicates name bare columns.
const list = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '));
const CHOICES = ['accept', 'decline', 'withdraw'] as const;
const SOURCES = ['fake-ledger', 'ledger'] as const;
const CONFIRMATION_STATUSES = ['pending', 'confirmed', 'failed', 'unknown'] as const;

/** The current time as stored: ISO 8601 UTC with milliseconds. */
export const sqliteNow = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

const HEX = '[0-9a-f]';
const UUID_GLOB = [8, 4, 4, 4, 12].map((length) => HEX.repeat(length)).join('-');
const ISO_MS_GLOB = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z';
const ledgerCheck = (table: string) => check(`${table}_ledger_id_check`, sql.raw(`ledger_id GLOB '${UUID_GLOB}'`));
const timeCheck = (table: string, column: string) =>
  check(`${table}_${column}_check`, sql.raw(`${column} GLOB '${ISO_MS_GLOB}'`));

/**
 * The integration's tables for SQLite, as Drizzle definitions; see the comment above for how values
 * are stored. Create them with the integration's SQLite migrations, not with your own drizzle-kit schema.
 */
export const consentDecisions = sqliteTable('consent_decisions', {
  customerId: text('customer_id').notNull(),
  ledgerId: text('ledger_id').notNull(),
  sessionId: text('session_id').notNull(),
  participantId: text('participant_id').notNull(),
  purposeId: text('purpose_id').notNull(),
  submissionId: text('submission_id').notNull(),
  noticeVersion: text('notice_version').notNull(),
  revision: integer('revision').notNull(),
  choice: text('choice', { enum: CHOICES }).notNull(),
  source: text('source', { enum: SOURCES }).notNull(),
  confirmationStatus: text('confirmation_status', { enum: CONFIRMATION_STATUSES }).notNull(),
  recordId: text('record_id'),
  updatedAt: text('updated_at').notNull().default(sqliteNow),
}, (t) => [
  primaryKey({ name: 'consent_decisions_pkey', columns: [t.customerId, t.ledgerId, t.sessionId, t.participantId, t.purposeId] }),
  ledgerCheck('consent_decisions'),
  check('consent_decisions_revision_check', sql`typeof(revision) = 'integer' AND revision > 0`),
  check('consent_decisions_choice_check', sql`choice IN (${list(CHOICES)})`),
  check('consent_decisions_source_check', sql`source IN (${list(SOURCES)})`),
  check('consent_decisions_confirmation_status_check', sql`confirmation_status IN (${list(CONFIRMATION_STATUSES)})`),
  check('consent_decisions_check', sql`record_id IS NULL OR confirmation_status IN ('pending', 'confirmed')`),
  check('consent_decisions_check1', sql`record_id IS NOT NULL OR confirmation_status <> 'confirmed'`),
]);

export const consentReceipts = sqliteTable('consent_receipts', {
  submissionId: text('submission_id').notNull().primaryKey(),
  customerId: text('customer_id').notNull(),
  ledgerId: text('ledger_id').notNull(),
  sessionId: text('session_id').notNull(),
  participantId: text('participant_id').notNull(),
  purposeId: text('purpose_id').notNull(),
  confirmationStatus: text('confirmation_status', { enum: CONFIRMATION_STATUSES }).notNull(),
  recordId: text('record_id'),
  choice: text('choice', { enum: CHOICES }),
  noticeVersion: text('notice_version'),
  createdAt: text('created_at').notNull().default(sqliteNow),
}, (t) => [
  ledgerCheck('consent_receipts'),
  timeCheck('consent_receipts', 'created_at'),
  check('consent_receipts_confirmation_status_check', sql`confirmation_status IN (${list(CONFIRMATION_STATUSES)})`),
  check('consent_receipts_choice_check', sql`choice IN (${list(CHOICES)})`),
  check('consent_receipts_check', sql`record_id IS NOT NULL OR confirmation_status <> 'confirmed'`),
  check('consent_receipts_check1', sql`(confirmation_status = 'confirmed') = (choice IS NULL AND notice_version IS NULL)`),
  index('consent_receipts_session_idx').on(t.customerId, t.ledgerId, t.sessionId, t.participantId, t.purposeId),
  index('consent_receipts_participant_idx').on(t.customerId, t.ledgerId, t.participantId),
  index('consent_receipts_unresolved_idx').on(t.customerId, t.ledgerId, t.createdAt)
    .where(sql`confirmation_status <> 'confirmed'`),
]);

export const recordingJobs = sqliteTable('recording_jobs', {
  egressId: text('egress_id').notNull().primaryKey(),
  customerId: text('customer_id').notNull(),
  ledgerId: text('ledger_id').notNull(),
  sessionId: text('session_id').notNull(),
  participantId: text('participant_id').notNull(),
  purposeId: text('purpose_id').notNull(),
  requestedPath: text('requested_path'),
  storageReference: text('storage_reference'),
  status: text('status', { enum: JOB_STATUSES }).notNull(),
  stopRequested: integer('stop_requested', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(sqliteNow),
  updatedAt: text('updated_at').notNull().default(sqliteNow),
}, (t) => [
  ledgerCheck('recording_jobs'),
  timeCheck('recording_jobs', 'created_at'),
  check('recording_jobs_status_check', sql`status IN (${list(JOB_STATUSES)})`),
  check('recording_jobs_stop_requested_check', sql`stop_requested IN (0, 1)`),
  index('recording_jobs_session_idx').on(t.customerId, t.ledgerId, t.sessionId, t.participantId),
  index('recording_jobs_participant_idx').on(t.customerId, t.ledgerId, t.participantId),
  index('recording_jobs_unfinished_idx').on(t.customerId, t.ledgerId, t.createdAt)
    .where(sql`status IN (${list(UNFINISHED_STATUSES)})`),
]);

export const recordingStarts = sqliteTable('recording_starts', {
  recordingId: text('recording_id').notNull().primaryKey(),
  customerId: text('customer_id').notNull(),
  ledgerId: text('ledger_id').notNull(),
  sessionId: text('session_id').notNull(),
  participantId: text('participant_id').notNull(),
  purposeId: text('purpose_id').notNull(),
  requestedPath: text('requested_path'),
  requestedAt: text('requested_at').notNull(),
  outcome: text('outcome', { enum: START_OUTCOMES }).notNull(),
  egressId: text('egress_id'),
  updatedAt: text('updated_at').notNull().default(sqliteNow),
}, (t) => [
  ledgerCheck('recording_starts'),
  timeCheck('recording_starts', 'requested_at'),
  check('recording_starts_outcome_check', sql`outcome IN (${list(START_OUTCOMES)})`),
  check('recording_starts_check', sql`(outcome = 'started') = (egress_id IS NOT NULL)`),
  uniqueIndex('recording_starts_unresolved_idx').on(t.customerId, t.ledgerId, t.sessionId, t.participantId)
    .where(sql`outcome = 'requested'`),
  index('recording_starts_session_idx').on(t.customerId, t.ledgerId, t.sessionId, t.participantId),
  index('recording_starts_participant_idx').on(t.customerId, t.ledgerId, t.participantId),
]);

/** The integration's SQLite tables. */
export const sqliteTables = { consentDecisions, consentReceipts, recordingJobs, recordingStarts };
export type SqliteTables = typeof sqliteTables;
