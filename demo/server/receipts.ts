import { setTimeout as delay } from 'node:timers/promises';
import type { Confirmation, ConsentDecision } from '../../src/index.js';
import type { ConsentReceipt } from '../../src/drizzle/index.js';
import type { IntegrationContext } from './context.js';

export type ReceiptFollowUpOptions = {
  integration: IntegrationContext;
  /** Submissions whose own write and read-back are still running; they are left alone. */
  inFlight: ReadonlySet<string>;
  /** Whether a session is one of this application's meetings. Other sessions are never touched. */
  ownsSession(sessionId: string): Promise<boolean>;
  /** The decision a submission recorded, from the request history. */
  decisionOf(submissionId: string): Promise<ConsentDecision | undefined>;
  log(message: string): void;
  intervalMs?: number;
  /** The pause after a receipt's first attempt; it doubles up to maxDelayMs. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** How long one read of an older submission's receipt may take. */
  readWindowMs?: number;
};

// At most this many receipts are read at once, and this many in one pass.
const CONCURRENCY = 2;
const PER_PASS = 20;

async function inBatches<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

// Only a definite outcome replaces pending, as in the integration's own refresh.
function definite(result: unknown, recordId: string): Confirmation | undefined {
  const status = (result as { status?: unknown } | null)?.status;
  if (status === 'failed') return { status: 'failed' };
  if (status === 'confirmed' && (result as { recordId?: unknown }).recordId === recordId) return { status: 'confirmed', recordId };
  return undefined;
}

/**
 * Reads accepted but unconfirmed Consent Ledger receipts again, in bounded passes: two at a time, at
 * most twenty per pass, and each receipt with a growing pause between attempts. It never writes
 * to Consent Ledger and never starts anything. A current decision is refreshed through the integration. An older
 * one that a newer decision replaced is read back with the same Consent Ledger adapter, and only its
 * receipt reference is settled: the store changes a decision only while it is still current, so
 * a late acceptance can never replace a newer withdrawal.
 */
export function createReceiptFollowUp(options: ReceiptFollowUpOptions) {
  const { integration, inFlight, log } = options;
  const intervalMs = options.intervalMs ?? 10_000;
  const baseDelayMs = options.baseDelayMs ?? 15_000;
  const maxDelayMs = options.maxDelayMs ?? 10 * 60_000;
  const readWindowMs = options.readWindowMs ?? 4_000;
  const attempts = new Map<string, { count: number; nextAt: number }>();
  let controller: AbortController | undefined;
  let loop: Promise<void> | undefined;

  async function follow(receipt: ConsentReceipt & { recordId: string }, signal: AbortSignal): Promise<void> {
    const scope = { sessionId: receipt.sessionId, participantId: receipt.participantId, purposeId: receipt.purposeId };
    const current = await integration.consent.getCurrentDecision(scope);
    if (current?.submissionId === receipt.submissionId) {
      await integration.consent.refreshConfirmation(scope);
      return;
    }
    // Read back only against the exact decision, rebuilt from the request linked to it. Without
    // one the receipt stays pending, looked at again only after its growing pause.
    const decision = await options.decisionOf(receipt.submissionId);
    if (!decision || typeof integration.ledger.refreshConfirmation !== 'function') return;
    const result: unknown = await integration.ledger.refreshConfirmation(
      { submissionId: receipt.submissionId, decision, source: integration.ledger.source, confirmation: { status: 'pending', recordId: receipt.recordId } },
      { submissionId: receipt.submissionId, signal: AbortSignal.any([signal, AbortSignal.timeout(readWindowMs)]), deadline: Date.now() + readWindowMs },
    );
    const settled = definite(result, receipt.recordId);
    if (settled) await integration.store.settle(scope, receipt.submissionId, settled);
  }

  async function pass(signal: AbortSignal): Promise<void> {
    const unresolved = await integration.store.listReceipts({ unresolved: true });
    const now = Date.now();
    const owned = new Map<string, boolean>();
    const due: (ConsentReceipt & { recordId: string })[] = [];
    let deferred = 0;
    for (const receipt of unresolved) {
      // Without a record ID there is nothing to read: the write may never have reached Consent Ledger.
      if (receipt.status !== 'pending' || receipt.recordId === undefined || inFlight.has(receipt.submissionId) ||
          (attempts.get(receipt.submissionId)?.nextAt ?? 0) > now) continue;
      if (!owned.has(receipt.sessionId)) owned.set(receipt.sessionId, await options.ownsSession(receipt.sessionId));
      if (!owned.get(receipt.sessionId)) continue;
      if (due.length < PER_PASS) due.push(receipt as ConsentReceipt & { recordId: string });
      else deferred += 1;
    }
    if (deferred > 0) log(`${deferred} pending receipt(s) wait for the next follow-up pass.`);
    let failures = 0;
    await inBatches(due, async (receipt) => {
      if (signal.aborted) return;
      try {
        await follow(receipt, signal);
      } catch {
        failures += 1;
      }
      const count = (attempts.get(receipt.submissionId)?.count ?? 0) + 1;
      attempts.set(receipt.submissionId, { count, nextAt: Date.now() + Math.min(baseDelayMs * 2 ** (count - 1), maxDelayMs) });
    });
    if (failures > 0) log(`${failures} receipt read(s) could not finish; they are tried again later.`);
    const open = new Set(unresolved.map((receipt) => receipt.submissionId));
    for (const submissionId of attempts.keys()) if (!open.has(submissionId)) attempts.delete(submissionId);
  }

  return {
    start(): void {
      if (loop) return;
      controller = new AbortController();
      const { signal } = controller;
      loop = (async () => {
        while (!signal.aborted) {
          try {
            await pass(signal);
          } catch {
            log('Receipt follow-up could not read the database; it tries again on the next pass.');
          }
          try {
            await delay(intervalMs, undefined, { signal });
          } catch {
            return;
          }
        }
      })();
    },

    async stop(): Promise<void> {
      controller?.abort();
      await loop;
    },
  };
}
