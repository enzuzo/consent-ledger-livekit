import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ConsentValidationError,
  confirmationSchema,
  copySubmission,
  decisionSchema,
  nonblank,
  scopeSchema,
  submissionSchema,
  type Confirmation,
  type ConsentDecision,
  type ConsentScope,
  type ConsentSubmission,
} from './model.js';
import {
  blockReason,
  type BlockReason,
  type ConsentPermission,
  type PermissionRequest,
} from './policy.js';
import { createMemoryConsentStore, type ConsentStateStore } from './store.js';

export type ConsentAdapterContext = {
  /** Stable for a submission across its write and any later refresh. */
  submissionId: string;
  signal: AbortSignal;
  /** Epoch milliseconds when the service stops waiting and reports unknown. */
  deadline: number;
  /**
   * Call as soon as Ledger accepts the write, before confirming it. The service
   * saves the record ID, so it survives a restart during read-back.
   */
  accepted?: (recordId: string) => void;
};

/**
 * A real adapter owns the approved Ledger mapping and receipt read-back.
 * It may return confirmed only after matching the stored receipt to this
 * decision. HTTP 202 alone means pending, never confirmed.
 */
export interface ConsentLedgerAdapter {
  readonly source: ConsentSubmission['source'];
  submitDecision(
    decision: Readonly<ConsentDecision>,
    context: ConsentAdapterContext,
  ): Promise<Confirmation>;
  /** Re-check a pending receipt without writing again. */
  refreshConfirmation?(
    submission: Readonly<ConsentSubmission>,
    context: ConsentAdapterContext,
  ): Promise<Confirmation>;
}

/** Called after a decision becomes current and after its receipt settles. */
export type ConsentListener = (submission: ConsentSubmission) => void | Promise<void>;

export interface ConsentClient {
  submitDecision(decision: ConsentDecision): Promise<ConsentSubmission>;
  getCurrentDecision(scope: ConsentScope): Promise<ConsentSubmission | undefined>;
  refreshConfirmation(scope: ConsentScope): Promise<ConsentSubmission | undefined>;
  checkPermission(request: PermissionRequest): Promise<ConsentPermission>;
  endSession(sessionId: string): Promise<void>;
  subscribe(listener: ConsentListener): () => void;
}

export type CreateConsentClientOptions = {
  ledger: ConsentLedgerAdapter;
  store?: ConsentStateStore;
  confirmationTimeoutMs?: number;
};

export class ConsentStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConsentStoreError';
  }
}

const permissionSchema = z.strictObject({
  sessionId: nonblank,
  purposeId: nonblank,
  participantIds: z.array(nonblank).min(1).max(10_000),
});

function scopeOf(decision: ConsentDecision): ConsentScope {
  return {
    sessionId: decision.sessionId,
    participantId: decision.participantId,
    purposeId: decision.purposeId,
  };
}

function frozenSubmission(submission: ConsentSubmission): Readonly<ConsentSubmission> {
  const copy = copySubmission(submission);
  Object.freeze(copy.decision);
  Object.freeze(copy.confirmation);
  return Object.freeze(copy);
}

export function createConsentClient(options: CreateConsentClientOptions): ConsentClient {
  const ledger = options?.ledger;
  const store = options?.store ?? createMemoryConsentStore();
  const checkedSource = z.enum(['fake-ledger', 'ledger']).safeParse(ledger?.source);
  const checkedTimeout = z.number().int().min(1).max(60_000).safeParse(
    options?.confirmationTimeoutMs === undefined ? 5_000 : options.confirmationTimeoutMs,
  );
  const storeMethods = ['get', 'install', 'settle', 'deleteSession'] as const;

  if (!ledger || typeof ledger.submitDecision !== 'function' ||
      !checkedSource.success || !checkedTimeout.success ||
      !store || storeMethods.some((name) => typeof store[name] !== 'function')) {
    throw new ConsentValidationError('Invalid consent adapter, store, or confirmation timeout (1-60000 ms).');
  }

  const source = checkedSource.data;
  const timeoutMs = checkedTimeout.data;
  const submit = ledger.submitDecision.bind(ledger);
  const refresh = typeof ledger.refreshConfirmation === 'function'
    ? ledger.refreshConfirmation.bind(ledger)
    : undefined;
  const listeners = new Set<ConsentListener>();

  function notify(submission: ConsentSubmission): void {
    for (const listener of listeners) {
      try {
        void Promise.resolve(listener(copySubmission(submission))).catch(() => {});
      } catch {
        // Listeners own their errors; they cannot change consent state.
      }
    }
  }

  async function confirmationFor(
    submission: ConsentSubmission,
    call: (context: ConsentAdapterContext) => Promise<Confirmation>,
  ): Promise<Confirmation> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let acceptedRecordId: string | undefined;
    // Once Ledger has accepted the write, an interrupted wait leaves it pending, not unknown.
    const fallback = (): Confirmation =>
      (acceptedRecordId ? { status: 'pending', recordId: acceptedRecordId } : { status: 'unknown' });

    try {
      const timeout = new Promise<Confirmation>((resolve) => {
        timer = setTimeout(() => {
          // Settle uncertainty before abort listeners can resolve the adapter.
          resolve(fallback());
          controller.abort();
        }, timeoutMs);
      });
      const context: ConsentAdapterContext = Object.freeze({
        submissionId: submission.submissionId,
        signal: controller.signal,
        deadline: Date.now() + timeoutMs,
        accepted(recordId: string) {
          if (acceptedRecordId !== undefined || !nonblank.safeParse(recordId).success) return;
          acceptedRecordId = recordId;
          // Saved at once so a restart during read-back keeps it. Only a pending row changes.
          void Promise.resolve()
            .then(() => store.settle(scopeOf(submission.decision), submission.submissionId, { status: 'pending', recordId }))
            .catch(() => {});
        },
      });
      const result: unknown = await Promise.race([
        Promise.resolve().then(() => call(context)),
        timeout,
      ]);
      const checked = confirmationSchema.safeParse(result);
      return checked.success ? checked.data : fallback();
    } catch {
      // A thrown adapter error cannot prove that a write was rejected.
      return fallback();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function readCurrent(scope: ConsentScope): Promise<ConsentSubmission | undefined> {
    let stored: unknown;
    try {
      stored = await store.get(scope);
    } catch (error) {
      throw new ConsentStoreError('Consent store read failed.', { cause: error });
    }
    if (stored === undefined) return undefined;

    const checked = submissionSchema.safeParse(stored);
    if (!checked.success ||
        checked.data.decision.sessionId !== scope.sessionId ||
        checked.data.decision.participantId !== scope.participantId ||
        checked.data.decision.purposeId !== scope.purposeId) {
      throw new ConsentStoreError('Consent store returned an invalid submission.');
    }
    return checked.data;
  }

  async function settle(submission: ConsentSubmission): Promise<void> {
    try {
      const settled = await store.settle(
        scopeOf(submission.decision),
        submission.submissionId,
        { ...submission.confirmation },
      );
      if (settled === true) notify(submission);
    } catch {
      // Only pending submissions are settled, so the stored status still denies capture.
    }
  }

  function checkedScope(input: ConsentScope): ConsentScope {
    const checked = scopeSchema.safeParse(input);
    if (!checked.success) {
      throw new ConsentValidationError('Invalid consent scope. Supply sessionId, participantId, and purposeId.');
    }
    return checked.data;
  }

  return {
    async submitDecision(input: ConsentDecision): Promise<ConsentSubmission> {
      const checked = decisionSchema.safeParse(input);
      if (!checked.success) {
        throw new ConsentValidationError('Invalid consent decision. Check its fields, choice, and positive safe-integer revision.');
      }

      const decision = checked.data;
      const pending: ConsentSubmission = {
        submissionId: randomUUID(),
        decision,
        source,
        confirmation: { status: 'pending' },
      };

      let installed: unknown;
      try {
        // Install the new choice before any I/O, including declines/withdrawals.
        installed = await store.install(copySubmission(pending));
      } catch (error) {
        throw new ConsentStoreError('Consent store could not install the decision.', { cause: error });
      }
      if (installed !== true) {
        throw new ConsentValidationError('Consent revision must be greater than the current revision.');
      }
      notify(pending);

      const confirmation = await confirmationFor(
        pending,
        (context) => submit(Object.freeze({ ...decision }), context),
      );
      const result: ConsentSubmission = { ...pending, confirmation };
      // Historical receipts may complete, but cannot replace a newer decision.
      await settle(result);
      return copySubmission(result);
    },

    async getCurrentDecision(input: ConsentScope): Promise<ConsentSubmission | undefined> {
      return readCurrent(checkedScope(input));
    },

    async refreshConfirmation(input: ConsentScope): Promise<ConsentSubmission | undefined> {
      const scope = checkedScope(input);
      const current = await readCurrent(scope);
      // A decision submitted through another Ledger source is not this adapter's to check.
      if (!current || current.confirmation.status !== 'pending' || !refresh || current.source !== source) return current;

      const snapshot = frozenSubmission(current);
      const confirmation = await confirmationFor(
        current,
        (context) => refresh(snapshot, context),
      );
      // Only a definite outcome replaces pending; a timeout keeps its recordId.
      if (confirmation.status === 'confirmed' || confirmation.status === 'failed') {
        await settle({ ...current, confirmation });
      }
      return readCurrent(scope);
    },

    async checkPermission(input: PermissionRequest): Promise<ConsentPermission> {
      const checked = permissionSchema.safeParse(input);
      if (!checked.success) {
        throw new ConsentValidationError('Invalid permission request. Supply sessionId, purposeId, and at least one participantId.');
      }

      const { sessionId, purposeId, participantIds } = checked.data;
      const reasons = await Promise.all(
        [...new Set(participantIds)].map(async (participantId) => {
          let reason: BlockReason | undefined;
          try {
            const current = await readCurrent({ sessionId, participantId, purposeId });
            // In a shared store, a receipt confirmed through another source (such as a test
            // adapter's simulated Ledger) never permits capture here.
            reason = blockReason(current) ?? (current?.source === source ? undefined : 'unconfirmed');
          } catch {
            // Consent that cannot be read is treated as not given.
            reason = 'unavailable';
          }
          return { participantId, reason };
        }),
      );
      const blocked = reasons.filter(
        (entry): entry is { participantId: string; reason: BlockReason } => entry.reason !== undefined,
      );
      return blocked.length === 0 ? { permitted: true } : { permitted: false, blocked };
    },

    async endSession(sessionId: string): Promise<void> {
      if (!nonblank.safeParse(sessionId).success) {
        throw new ConsentValidationError('Invalid sessionId.');
      }
      try {
        await store.deleteSession(sessionId);
      } catch (error) {
        throw new ConsentStoreError('Consent store could not end the session.', { cause: error });
      }
    },

    subscribe(listener: ConsentListener): () => void {
      if (typeof listener !== 'function') {
        throw new ConsentValidationError('Consent listener must be a function.');
      }
      const entry: ConsentListener = (submission) => listener(submission);
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
  };
}
