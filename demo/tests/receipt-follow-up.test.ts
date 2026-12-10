import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createReceiptFollowUp } from '../server/receipts.js';
import type { IntegrationContext } from '../server/context.js';

// The receipt follow-up loop on its own, with stand-ins for the integration objects.
test('a replaced receipt with no request in the history is never read or settled, and is looked at only after a growing pause', async () => {
  const replaced = {
    sessionId: 'consent-ledger-meeting-follow-up', participantId: 'p-alice', purposeId: 'meeting-recording',
    submissionId: 'replaced-acceptance', status: 'pending', recordId: 'record-1', createdAt: '2026-11-05T10:00:00.000000Z',
  };
  let lookups = 0;
  let reads = 0;
  let settled = 0;
  const integration = {
    consent: {
      // A newer decision is current, so the replaced one needs its own decision to be read back.
      async getCurrentDecision() {
        return { submissionId: 'newer-withdrawal' };
      },
    },
    store: {
      async listReceipts() {
        return [replaced];
      },
      async settle() {
        settled += 1;
        return true;
      },
    },
    ledger: {
      source: 'ledger',
      async refreshConfirmation() {
        reads += 1;
        return { status: 'confirmed', recordId: 'record-1' };
      },
    },
  } as unknown as IntegrationContext;
  const followUp = createReceiptFollowUp({
    integration,
    inFlight: new Set(),
    log: () => {},
    ownsSession: async () => true,
    async decisionOf() {
      lookups += 1;
      return undefined;
    },
    // A pass every 5 ms, and pauses of 40, 80, 160, then 320 ms for this receipt.
    intervalMs: 5,
    baseDelayMs: 40,
  });
  followUp.start();
  await delay(400);
  await followUp.stop();
  assert.ok(lookups >= 1 && lookups <= 6, `looked up ${lookups} times in 400 ms, not on every pass`);
  assert.equal(reads, 0, 'never read back without its exact decision');
  assert.equal(settled, 0);
});
