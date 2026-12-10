import { z } from 'zod';

export type ConsentChoice = 'accept' | 'decline' | 'withdraw';

export type ConsentDecision = {
  sessionId: string;
  participantId: string;
  purposeId: string;
  noticeVersion: string;
  revision: number;
  choice: ConsentChoice;
};

export type Confirmation =
  | { status: 'pending'; recordId?: string }
  | { status: 'confirmed'; recordId: string }
  | { status: 'failed' }
  | { status: 'unknown' };

export type ConsentSubmission = {
  /** Generated for each installed decision; identifies it in stores and Ledger payloads. */
  submissionId: string;
  decision: ConsentDecision;
  source: 'fake-ledger' | 'ledger';
  confirmation: Confirmation;
};

export type ConsentScope = Pick<
  ConsentDecision,
  'sessionId' | 'participantId' | 'purposeId'
>;

export class ConsentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsentValidationError';
  }
}

// A NUL character or a lone surrogate cannot be stored faithfully (databases reject or
// replace them), so two different IDs could otherwise share one stored decision.
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const nonblank = z.string().min(1).refine((value) => value.trim().length > 0 && !UNSTORABLE.test(value));
export const scopeSchema = z.strictObject({
  sessionId: nonblank,
  participantId: nonblank,
  purposeId: nonblank,
});
export const decisionSchema = scopeSchema.extend({
  noticeVersion: nonblank,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  choice: z.enum(['accept', 'decline', 'withdraw']),
});
export const confirmationSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('pending'), recordId: nonblank.optional() }),
  z.strictObject({ status: z.literal('confirmed'), recordId: nonblank }),
  z.strictObject({ status: z.literal('failed') }),
  z.strictObject({ status: z.literal('unknown') }),
]);
export const submissionSchema = z.strictObject({
  submissionId: nonblank,
  decision: decisionSchema,
  source: z.enum(['fake-ledger', 'ledger']),
  confirmation: confirmationSchema,
});

export function copySubmission(submission: ConsentSubmission): ConsentSubmission {
  return {
    submissionId: submission.submissionId,
    decision: { ...submission.decision },
    source: submission.source,
    confirmation: { ...submission.confirmation },
  };
}
