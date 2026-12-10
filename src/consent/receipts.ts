import { z } from 'zod';
import {
  ConsentValidationError,
  nonblank,
  scopeSchema,
  submissionSchema,
  type Confirmation,
  type ConsentChoice,
  type ConsentScope,
  type ConsentSubmission,
} from './model.js';
import type { ConsentStateStore, CurrentDecisionSource } from './store.js';

/** A reference from a submission to its Ledger receipt, kept after the session ends. */
export type ConsentReceipt = ConsentScope & {
  submissionId: string;
  status: Confirmation['status'];
  /** Ledger's record ID once Ledger accepted the write, kept even if confirming it later failed. */
  recordId?: string;
  /** Kept only until Ledger confirms the receipt; Ledger then holds the decision. */
  choice?: ConsentChoice;
  noticeVersion?: string;
  /** When the decision was installed, as an ISO 8601 UTC timestamp. */
  createdAt: string;
};

export type ConsentReceiptFilter = {
  sessionId?: string;
  participantId?: string;
  /** Only receipts Ledger has not confirmed: pending, failed, or unknown. */
  unresolved?: boolean;
};

/** A database-backed consent store: current decisions plus the receipt references that outlive them. */
export interface ReceiptConsentStore extends ConsentStateStore, CurrentDecisionSource {
  /** Receipt references, including superseded submissions and ended sessions, oldest first. */
  listReceipts(filter: ConsentReceiptFilter): Promise<ConsentReceipt[]>;
}

export const currentFilterSchema = z.strictObject({ purposeId: nonblank.optional() });
export const receiptFilterSchema = z.strictObject({
  sessionId: nonblank.optional(),
  participantId: nonblank.optional(),
  unresolved: z.boolean().optional(),
}).refine((filter) => filter.sessionId !== undefined || filter.participantId !== undefined || filter.unresolved === true);
const receiptSchema = scopeSchema.extend({
  submissionId: nonblank,
  status: z.enum(['pending', 'confirmed', 'failed', 'unknown']),
  recordId: nonblank.optional(),
  choice: z.enum(['accept', 'decline', 'withdraw']).optional(),
  noticeVersion: nonblank.optional(),
  createdAt: z.iso.datetime(),
}).refine((receipt) => receipt.status !== 'confirmed' || receipt.recordId !== undefined);

const REVISION_TEXT = /^[1-9][0-9]{0,15}$/;

/** A revision read as text, because drivers differ on 64-bit integers. Anything else is NaN, which validation refuses. */
export function revisionFrom(value: unknown): number {
  return typeof value === 'string' && REVISION_TEXT.test(value) ? Number(value) : Number.NaN;
}

function present<T extends string>(key: T, value: unknown): Partial<Record<T, unknown>> {
  return value === null || value === undefined ? {} : { [key]: value } as Record<T, unknown>;
}

/** The status and record ID columns for a confirmation. */
export function confirmationColumns(confirmation: Confirmation): [Confirmation['status'], string | null] {
  return [confirmation.status, 'recordId' in confirmation ? confirmation.recordId ?? null : null];
}

/** A stored decision row, by column name, as a validated submission; undefined if it cannot be trusted. */
export function submissionFromRow(row: Record<string, unknown>): ConsentSubmission | undefined {
  const checked = submissionSchema.safeParse({
    submissionId: row.submission_id,
    decision: {
      sessionId: row.session_id,
      participantId: row.participant_id,
      purposeId: row.purpose_id,
      noticeVersion: row.notice_version,
      revision: revisionFrom(row.revision),
      choice: row.choice,
    },
    source: row.source,
    confirmation: { status: row.confirmation_status, ...present('recordId', row.record_id) },
  });
  return checked.success ? checked.data : undefined;
}

/** A stored receipt row, by column name, as a validated receipt; undefined if it cannot be trusted. */
export function receiptFromRow(row: Record<string, unknown>): ConsentReceipt | undefined {
  const checked = receiptSchema.safeParse({
    sessionId: row.session_id,
    participantId: row.participant_id,
    purposeId: row.purpose_id,
    submissionId: row.submission_id,
    status: row.confirmation_status,
    ...present('recordId', row.record_id),
    ...present('choice', row.choice),
    ...present('noticeVersion', row.notice_version),
    createdAt: row.created_at,
  });
  return checked.success ? checked.data as ConsentReceipt : undefined;
}

/** Validates store input, throwing ConsentValidationError with `message` when it is invalid. */
export function checkedInput<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConsentValidationError(message);
  return result.data;
}
