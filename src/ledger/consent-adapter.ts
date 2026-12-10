import { setTimeout as delay } from 'node:timers/promises';
import type { Confirmation, ConsentDecision } from '../consent/model.js';
import type { ConsentAdapterContext, ConsentLedgerAdapter } from '../consent/service.js';
import type {
  HttpLedgerClient,
  LedgerRecord,
  LedgerWritePayload,
} from './http.js';
import type { LedgerConsentMapping } from './mapping.js';

export type LedgerConsentAdapterOptions = {
  client: HttpLedgerClient;
  /** Turns a decision into a write payload, such as proposedLedgerMapping() from ./mapping.ts. */
  mapping: LedgerConsentMapping;
  /** Delay before the first read-back; later delays double up to 1 s. Default 100 ms. */
  readBackIntervalMs?: number;
};

const MAX_READ_BACK_DELAY_MS = 1_000;
// Return pending this long before the service deadline turns the result into unknown.
const RETURN_MARGIN_MS = 100;
const MAX_COMPARE_DEPTH = 64;

// Compare JSON values, ignoring properties whose value is undefined.
function jsonEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (left === right) return true;
  if (depth > MAX_COMPARE_DEPTH) return false;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => jsonEqual(value, right[index], depth + 1));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) =>
    Object.hasOwn(rightRecord, key) && jsonEqual(leftRecord[key], rightRecord[key], depth + 1));
}

// The read returns the submitted metadata next to Ledger's own fields: the
// record's identity, recordedAt, and the country and region it adds. Ledger
// stores UUIDs in lowercase and categories without duplicates (first one kept).
// Everything else must match exactly.
function matchesPayload(record: LedgerRecord, expected: LedgerWritePayload): boolean {
  const {
    ledgerId,
    id: _id,
    recordedAt: _recordedAt,
    country: _country,
    region: _region,
    ...storedMetadata
  } = record.metadata;
  return ledgerId.toLowerCase() === expected.ledgerId.toLowerCase() &&
    record.spec.action === expected.action &&
    jsonEqual(record.spec.categories, [...new Set(expected.categories)]) &&
    jsonEqual(record.spec.surface, expected.surface) &&
    jsonEqual(storedMetadata, expected.metadata ?? {});
}

export function createLedgerConsentAdapter(options: LedgerConsentAdapterOptions): ConsentLedgerAdapter {
  const client = options?.client;
  const mapping = options?.mapping;
  const intervalMs = options?.readBackIntervalMs ?? 100;
  if (!client || typeof client.readRecord !== 'function' || typeof client.writeRecord !== 'function' ||
      typeof client.ledgerId !== 'string' || typeof mapping !== 'function' ||
      !Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 10_000) {
    throw new TypeError('Ledger consent adapter requires a client, a mapping, and a readBackIntervalMs of 1-10000.');
  }
  const { ledgerId } = client;

  function payloadFor(
    decision: Readonly<ConsentDecision>,
    submissionId: string,
  ): LedgerWritePayload | undefined {
    try {
      return mapping({ ledgerId, submissionId, decision });
    } catch {
      return undefined;
    }
  }

  // Poll until the receipt is readable, staying inside the service deadline.
  async function readBack(
    recordId: string,
    expected: LedgerWritePayload,
    context: ConsentAdapterContext,
    firstDelayMs: number,
  ): Promise<Confirmation> {
    const pending: Confirmation = { status: 'pending', recordId };
    const budgetMs = context.deadline - Date.now() - RETURN_MARGIN_MS;
    if (budgetMs <= 0) return pending;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(budgetMs)]);
    let waitMs = firstDelayMs;

    while (true) {
      try {
        if (waitMs > 0) await delay(waitMs, undefined, { signal });
        const read = await client.readRecord(recordId, { signal });
        if (read.status === 'found') {
          // A different stored record means this decision was not recorded as sent.
          return matchesPayload(read.record, expected) ? { status: 'confirmed', recordId } : { status: 'failed' };
        }
      } catch {
        // The write was accepted; a failed or cancelled read cannot show otherwise.
        return pending;
      }
      waitMs = Math.min(Math.max(waitMs, intervalMs) * 2, MAX_READ_BACK_DELAY_MS);
    }
  }

  return {
    source: 'ledger',

    async submitDecision(decision, context) {
      const payload = payloadFor(decision, context.submissionId);
      if (!payload) return { status: 'failed' };

      const written = await client.writeRecord(payload, { signal: context.signal });
      if (written.status === 'rejected') return { status: 'failed' };
      if (written.status === 'unknown') return { status: 'unknown' };
      // Ledger has queued the record: hand over its ID before reading it back.
      context.accepted?.(written.recordId);
      return readBack(written.recordId, payload, context, intervalMs);
    },

    async refreshConfirmation(submission, context) {
      const { confirmation } = submission;
      if (confirmation.status !== 'pending' || !confirmation.recordId) return confirmation;
      const payload = payloadFor(submission.decision, submission.submissionId);
      if (!payload) return confirmation;
      return readBack(confirmation.recordId, payload, context, 0);
    },
  };
}
