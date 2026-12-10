import {
  copySubmission,
  type Confirmation,
  type ConsentScope,
  type ConsentSubmission,
} from './model.js';

/**
 * Current-decision storage. A shared implementation (for example
 * SQLite through Drizzle) lets several backend instances agree on revision order.
 * Each method must be atomic for its scope and must not keep caller objects.
 */
export interface ConsentStateStore {
  get(scope: ConsentScope): Promise<ConsentSubmission | undefined>;
  /** Store `next` only if its revision is greater than the current one for its scope. */
  install(next: ConsentSubmission): Promise<boolean>;
  /**
   * Replace the confirmation only while `submissionId` is still current for its
   * scope and its confirmation is still pending, so the first outcome stays.
   */
  settle(
    scope: ConsentScope,
    submissionId: string,
    confirmation: Confirmation,
  ): Promise<boolean>;
  /** Forget every scope in the session, so later revisions may start again at 1. */
  deleteSession(sessionId: string): Promise<void>;
}

/** Lists current decisions, so recordings and receipts can be reconciled after a restart. */
export interface CurrentDecisionSource {
  /** Current decisions in sessions that have not ended. */
  listCurrent(filter?: { purposeId?: string }): Promise<ConsentSubmission[]>;
}

function participantKey(scope: ConsentScope): string {
  return JSON.stringify([scope.participantId, scope.purposeId]);
}

/** Process-local store: each instance starts empty and loses state on restart. */
export function createMemoryConsentStore(): ConsentStateStore & CurrentDecisionSource {
  const sessions = new Map<string, Map<string, ConsentSubmission>>();

  return {
    async get(scope) {
      const submission = sessions.get(scope.sessionId)?.get(participantKey(scope));
      return submission ? copySubmission(submission) : undefined;
    },

    async install(next) {
      const { sessionId } = next.decision;
      const session = sessions.get(sessionId) ?? new Map<string, ConsentSubmission>();
      const key = participantKey(next.decision);
      const previous = session.get(key);
      if (previous && next.decision.revision <= previous.decision.revision) return false;
      session.set(key, copySubmission(next));
      sessions.set(sessionId, session);
      return true;
    },

    async settle(scope, submissionId, confirmation) {
      const session = sessions.get(scope.sessionId);
      const key = participantKey(scope);
      const previous = session?.get(key);
      if (!session || previous?.submissionId !== submissionId || previous.confirmation.status !== 'pending') return false;
      session.set(key, { ...copySubmission(previous), confirmation: { ...confirmation } });
      return true;
    },

    async deleteSession(sessionId) {
      sessions.delete(sessionId);
    },

    async listCurrent(filter = {}) {
      return [...sessions.values()]
        .flatMap((session) => [...session.values()])
        .filter((submission) => filter.purposeId === undefined || submission.decision.purposeId === filter.purposeId)
        .map(copySubmission);
    },
  };
}
