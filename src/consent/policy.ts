import type { ConsentSubmission } from './model.js';

export type BlockReason =
  | 'missing'
  | 'declined'
  | 'withdrawn'
  | 'unconfirmed'
  | 'unavailable';

export type PermissionRequest = {
  sessionId: string;
  purposeId: string;
  participantIds: string[];
};

export type ConsentPermission =
  | { permitted: true }
  | {
    permitted: false;
    blocked: { participantId: string; reason: BlockReason }[];
  };

/**
 * Fail safe: only a current acceptance with a confirmed receipt permits capture.
 * Declines and withdrawals block immediately, whatever their receipt status.
 */
export function blockReason(
  submission: ConsentSubmission | undefined,
): BlockReason | undefined {
  if (!submission) return 'missing';
  if (submission.decision.choice === 'decline') return 'declined';
  if (submission.decision.choice === 'withdraw') return 'withdrawn';
  return submission.confirmation.status === 'confirmed' ? undefined : 'unconfirmed';
}

export function isPermitted(submission: ConsentSubmission | undefined): boolean {
  return blockReason(submission) === undefined;
}
