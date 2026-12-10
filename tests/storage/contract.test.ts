import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  ConsentStoreError,
  ConsentValidationError,
  createConsentClient,
  type Confirmation,
  type ConsentDecision,
  type ConsentLedgerAdapter,
  type ConsentScope,
  type ConsentSubmission,
} from '../../src/index.js';
import type { RecordingJob, RecordingStartIntent } from '../../src/livekit/jobs.js';
import { backendKinds, customer, type StorageBackend } from '../support/storage-backends.js';

// One contract for the database-backed stores: the Drizzle stores on SQLite. Each subtest gets fresh,
// empty tables.

function decision(overrides: Partial<ConsentDecision> = {}): ConsentDecision {
  return {
    sessionId: 'session-a',
    participantId: 'alice',
    purposeId: 'recording',
    noticeVersion: 'notice-1',
    revision: 1,
    choice: 'accept',
    ...overrides,
  };
}

function submission(id: string, overrides: Partial<ConsentDecision> = {}, confirmation: Confirmation = { status: 'pending' }): ConsentSubmission {
  return { submissionId: id, decision: decision(overrides), source: 'ledger', confirmation };
}

function scopeOf(value: Partial<ConsentDecision> = {}): ConsentScope {
  const { sessionId, participantId, purposeId } = decision(value);
  return { sessionId, participantId, purposeId };
}

const permissionFor = (participantIds: string[], sessionId = 'session-a') => ({ sessionId, purposeId: 'recording', participantIds });

// A Ledger adapter whose receipts each test settles by hand. It is a test double: nothing here is a
// real Ledger confirmation.
function manualLedger(source: ConsentLedgerAdapter['source'] = 'ledger') {
  const waiting: ((confirmation: Confirmation) => void)[] = [];
  const adapter: ConsentLedgerAdapter = {
    source,
    submitDecision: () => new Promise<Confirmation>((resolve) => { waiting.push(resolve); }),
  };
  return { adapter, settleNext: (confirmation: Confirmation) => waiting.shift()?.(confirmation), waiting };
}

const confirmingLedger: ConsentLedgerAdapter = {
  source: 'ledger',
  async submitDecision(value) { return { status: 'confirmed', recordId: `record-${value.participantId}-${value.revision}` }; },
};

const recordingIds = [1, 2, 3, 4, 5, 6].map((digit) => `${digit}0000000-0000-4000-8000-00000000000${digit}`);

function intent(index: number, overrides: Partial<RecordingStartIntent> = {}): RecordingStartIntent {
  return {
    room: 'meeting-a',
    participantId: 'alice',
    recordingId: recordingIds[index],
    purposeId: 'recording',
    requestedPath: `recordings/${recordingIds[index]}.mp4`,
    requestedAt: `2026-11-05T10:00:0${index}.000Z`,
    ...overrides,
  };
}

function job(overrides: Partial<RecordingJob> = {}): RecordingJob {
  return {
    room: 'meeting-a',
    participantId: 'alice',
    egressId: 'EG_1',
    purposeId: 'recording',
    requestedPath: 'recordings/0f8c.mp4',
    status: 'starting',
    stopRequested: false,
    ...overrides,
  };
}

function shuffled<T>(values: T[]): T[] {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

for (const kind of backendKinds) {
  test(`storage contract: ${kind.name}`, async (t) => {
    // Opens a fresh backend for one subtest and always closes it.
    const withBackend = (name: string, run: (backend: StorageBackend) => Promise<void>) =>
      t.test(name, async () => {
        const backend = await kind.open();
        try { await run(backend); } finally { await backend.close(); }
      });

    // Consent decisions.

    await withBackend('stores acceptance, decline, and withdrawal; only a higher revision replaces the current decision', async (backend) => {
      const store = backend.consentStore();
      assert.equal(await store.get(scopeOf()), undefined);
      assert.equal(await store.install(submission('s1')), true);
      assert.deepEqual(await store.get(scopeOf()), submission('s1'));
      assert.equal(await store.install(submission('s1-again')), false, 'an equal revision is refused');
      assert.equal(await store.install(submission('s2', { revision: 2, choice: 'decline' })), true);
      assert.equal((await store.get(scopeOf()))?.decision.choice, 'decline');
      assert.equal(await store.install(submission('s-old', { revision: 1, choice: 'accept' })), false, 'an older revision is refused');
      assert.equal(await store.install(submission('s3', { revision: 3, choice: 'withdraw' })), true);
      assert.deepEqual(await store.get(scopeOf()), submission('s3', { revision: 3, choice: 'withdraw' }));
      const largest = Number.MAX_SAFE_INTEGER;
      assert.equal(await store.install(submission('s-max', { revision: largest, choice: 'accept' })), true);
      assert.equal((await store.get(scopeOf()))?.decision.revision, largest);

      // Returned objects are copies.
      const read = await store.get(scopeOf());
      assert.ok(read);
      read.decision.choice = 'withdraw';
      assert.equal((await store.get(scopeOf()))?.decision.choice, 'accept');

      await assert.rejects(store.install({ ...submission('bad'), decision: decision({ revision: 0 }) }), ConsentValidationError);
      await assert.rejects(store.install({ ...submission('bad'), decision: decision({ revision: largest + 1 }) }), ConsentValidationError);
      await assert.rejects(store.settle(scopeOf(), 's', { status: 'confirmed' } as never), ConsentValidationError);
      await assert.rejects(store.get({ ...scopeOf(), sessionId: ' ' }), ConsentValidationError);
      await assert.rejects(store.deleteSession(''), ConsentValidationError);
    });

    await withBackend('keeps revisions independent for each session, participant, and purpose', async (backend) => {
      const store = backend.consentStore();
      assert.equal(await store.install(submission('base', { revision: 5 })), true);
      for (const other of [{ sessionId: 'session-b' }, { participantId: 'bob' }, { purposeId: 'transcription' }]) {
        assert.equal(await store.install(submission(`one-${Object.values(other)[0]}`, { ...other, choice: 'decline' })), true,
          'another scope starts again at revision 1');
      }
      assert.equal((await store.get(scopeOf()))?.submissionId, 'base');
      assert.equal((await store.get(scopeOf({ participantId: 'bob' })))?.decision.choice, 'decline');
      assert.equal(await store.install(submission('base-2', { revision: 5 })), false);
    });

    await withBackend('settles only a pending confirmation of the current submission, and the first outcome stays', async (backend) => {
      const store = backend.consentStore();
      await store.install(submission('s1'));
      await store.install(submission('s2', { revision: 2, choice: 'withdraw' }));
      assert.equal(await store.settle(scopeOf(), 's1', { status: 'confirmed', recordId: 'old' }), false,
        'a superseded submission never settles the current decision');
      assert.equal(await store.settle(scopeOf(), 's2', { status: 'pending', recordId: 'record-2' }), true);
      assert.deepEqual((await store.get(scopeOf()))?.confirmation, { status: 'pending', recordId: 'record-2' });
      assert.equal(await store.settle(scopeOf(), 's2', { status: 'confirmed', recordId: 'record-2' }), true);
      assert.equal(await store.settle(scopeOf(), 's2', { status: 'unknown' }), false, 'the first outcome stays');
      assert.deepEqual((await store.get(scopeOf()))?.confirmation, { status: 'confirmed', recordId: 'record-2' });
      assert.equal(await store.settle({ ...scopeOf(), participantId: 'nobody' }, 's2', { status: 'failed' }), false);
    });

    await withBackend('a late acceptance receipt never overrides a newer withdrawal', async (backend) => {
      const ledger = manualLedger();
      const consent = createConsentClient({ ledger: ledger.adapter, store: backend.consentStore() });
      const accepting = consent.submitDecision(decision());
      while (ledger.waiting.length < 1) await new Promise((resolve) => setImmediate(resolve));
      const withdrawing = consent.submitDecision(decision({ revision: 2, choice: 'withdraw' }));
      while (ledger.waiting.length < 2) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'withdrawn' }] }, 'the withdrawal blocks before its receipt');

      // The acceptance's receipt arrives after the withdrawal was installed.
      ledger.settleNext({ status: 'confirmed', recordId: 'record-accept' });
      await accepting;
      const current = await consent.getCurrentDecision(scopeOf());
      assert.equal(current?.decision.choice, 'withdraw');
      assert.deepEqual(current?.confirmation, { status: 'pending' });
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'withdrawn' }] });
      ledger.settleNext({ status: 'confirmed', recordId: 'record-withdraw' });
      await withdrawing;
      assert.deepEqual((await consent.getCurrentDecision(scopeOf()))?.confirmation, { status: 'confirmed', recordId: 'record-withdraw' });
    });

    await withBackend('only a confirmed acceptance from this Ledger source permits recording', async (backend) => {
      const ledger = manualLedger();
      const consent = createConsentClient({ ledger: ledger.adapter, store: backend.consentStore() });
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'missing' }] });

      const accepting = consent.submitDecision(decision());
      while (ledger.waiting.length < 1) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'unconfirmed' }] }, 'a pending acceptance does not permit');
      ledger.settleNext({ status: 'unknown' });
      await accepting;
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'unconfirmed' }] }, 'nor does an unknown receipt');

      const failing = consent.submitDecision(decision({ revision: 2 }));
      while (ledger.waiting.length < 1) await new Promise((resolve) => setImmediate(resolve));
      ledger.settleNext({ status: 'failed' });
      await failing;
      assert.equal((await consent.checkPermission(permissionFor(['alice']))).permitted, false, 'nor a failed one');

      const confirming = consent.submitDecision(decision({ revision: 3 }));
      while (ledger.waiting.length < 1) await new Promise((resolve) => setImmediate(resolve));
      ledger.settleNext({ status: 'confirmed', recordId: 'record-3' });
      await confirming;
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])), { permitted: true });

      // A receipt a test adapter confirmed, in the same tables, never permits capture for the real source.
      const synthetic = createConsentClient({
        ledger: { source: 'fake-ledger', async submitDecision() { return { status: 'confirmed', recordId: 'synthetic' }; } },
        store: backend.consentStore(),
      });
      await synthetic.submitDecision(decision({ participantId: 'bob' }));
      assert.deepEqual(await synthetic.checkPermission(permissionFor(['bob'])), { permitted: true });
      assert.deepEqual(await consent.checkPermission(permissionFor(['bob'])),
        { permitted: false, blocked: [{ participantId: 'bob', reason: 'unconfirmed' }] });
    });

    await withBackend('keeps receipt references after supersession and after the session ends', async (backend) => {
      const store = backend.consentStore();
      await store.install(submission('r1-accept'));
      await store.install(submission('r2-withdraw', { revision: 2, choice: 'withdraw' }));
      assert.equal(await store.settle(scopeOf(), 'r1-accept', { status: 'confirmed', recordId: 'record-1' }), false);
      await store.settle(scopeOf(), 'r2-withdraw', { status: 'pending', recordId: 'record-2' });
      await store.install(submission('r3-bob', { participantId: 'bob', choice: 'decline' }));
      await store.install(submission('r4-carol', { participantId: 'carol' }));
      await store.settle(scopeOf({ participantId: 'carol' }), 'r4-carol', { status: 'pending', recordId: 'record-carol' });
      await store.settle(scopeOf({ participantId: 'carol' }), 'r4-carol', { status: 'failed' });
      await store.install(submission('r5-other-meeting', { sessionId: 'session-b' }));

      await store.deleteSession('session-a');
      assert.equal(await store.get(scopeOf()), undefined);
      const receipts = await store.listReceipts({ sessionId: 'session-a' });
      for (const receipt of receipts) assert.match(receipt.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3,6}Z$/);
      const reference = { sessionId: 'session-a', purposeId: 'recording', noticeVersion: 'notice-1' };
      assert.deepEqual(receipts.map(({ createdAt: _, ...rest }) => rest), [
        { sessionId: 'session-a', participantId: 'alice', purposeId: 'recording', submissionId: 'r1-accept', status: 'confirmed', recordId: 'record-1' },
        { ...reference, participantId: 'alice', submissionId: 'r2-withdraw', status: 'pending', recordId: 'record-2', choice: 'withdraw' },
        { ...reference, participantId: 'bob', submissionId: 'r3-bob', status: 'pending', choice: 'decline' },
        { ...reference, participantId: 'carol', submissionId: 'r4-carol', status: 'failed', recordId: 'record-carol', choice: 'accept' },
      ]);
      assert.deepEqual((await store.listReceipts({ participantId: 'alice' })).map((r) => r.submissionId),
        ['r1-accept', 'r2-withdraw', 'r5-other-meeting']);
      assert.deepEqual((await store.listReceipts({ unresolved: true })).map((r) => r.submissionId),
        ['r2-withdraw', 'r3-bob', 'r4-carol', 'r5-other-meeting']);
      for (const bad of [{ sessionId: ' ' }, {}, { unresolved: false }, { sessionId: 'session-a', extra: true }]) {
        await assert.rejects(store.listReceipts(bad as never), ConsentValidationError);
      }
    });

    await withBackend('lists current decisions for recovery, optionally for one purpose', async (backend) => {
      const store = backend.consentStore();
      await store.install(submission('a', { choice: 'withdraw' }));
      await store.install(submission('b', { participantId: 'bob' }));
      await store.install(submission('c', { purposeId: 'transcription' }));
      assert.deepEqual((await store.listCurrent()).map((s) => s.submissionId), ['a', 'c', 'b']);
      assert.deepEqual((await store.listCurrent({ purposeId: 'recording' })).map((s) => s.submissionId), ['a', 'b']);
      await store.deleteSession('session-a');
      assert.deepEqual(await store.listCurrent(), []);
      await assert.rejects(store.listCurrent({ purposeId: '' }), ConsentValidationError);
    });

    await withBackend('shares decisions between backend instances and keeps revision order across them', async (backend) => {
      const first = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      const second = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      await first.submitDecision(decision());
      assert.deepEqual(await second.checkPermission(permissionFor(['alice'])), { permitted: true });
      await assert.rejects(second.submitDecision(decision()), ConsentValidationError, 'the same revision cannot be installed twice');
      await second.submitDecision(decision({ revision: 2, choice: 'withdraw' }));
      assert.deepEqual(await first.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'withdrawn' }] });
    });

    await withBackend('limits every operation to its customer and ledger', async (backend) => {
      const mine = backend.consentStore();
      const otherCustomer = backend.consentStore({ ...customer, customerId: 'customer-b' });
      const otherLedger = backend.consentStore({ ...customer, ledgerId: '22222222-2222-4222-8222-222222222222' });

      assert.equal(await mine.install(submission('mine-1')), true);
      assert.equal(await otherCustomer.install(submission('other-customer-1', { choice: 'withdraw' })), true);
      assert.equal(await otherLedger.install(submission('other-ledger-1', { choice: 'decline' })), true);
      assert.equal(await backend.consentStore({ ...customer, ledgerId: customer.ledgerId.toUpperCase() }).install(submission('mine-1-again')),
        false, 'a ledger ID in capitals is the same ledger');

      assert.equal((await mine.get(scopeOf()))?.submissionId, 'mine-1');
      assert.equal((await otherCustomer.get(scopeOf()))?.submissionId, 'other-customer-1');
      assert.deepEqual((await mine.listCurrent()).map((s) => s.submissionId), ['mine-1']);
      assert.deepEqual((await otherLedger.listReceipts({ sessionId: 'session-a' })).map((r) => r.submissionId), ['other-ledger-1']);
      assert.deepEqual((await otherCustomer.listReceipts({ unresolved: true })).map((r) => r.submissionId), ['other-customer-1']);

      // Knowing another customer's submission ID is not enough to settle it.
      assert.equal(await otherCustomer.settle(scopeOf(), 'mine-1', { status: 'confirmed', recordId: 'forged' }), false);
      assert.equal(await otherLedger.settle(scopeOf(), 'mine-1', { status: 'failed' }), false);
      assert.deepEqual((await mine.get(scopeOf()))?.confirmation, { status: 'pending' });
      assert.deepEqual((await mine.listReceipts({ sessionId: 'session-a' })).map((r) => r.status), ['pending']);

      // Ending the meeting for one customer leaves the others' decisions in place.
      await mine.deleteSession('session-a');
      assert.equal(await mine.get(scopeOf()), undefined);
      assert.equal((await otherCustomer.get(scopeOf()))?.submissionId, 'other-customer-1');
      assert.equal((await otherLedger.get(scopeOf()))?.submissionId, 'other-ledger-1');

      for (const bad of [{ customerId: ' ' }, { customerId: 'customer-a ' }, { ledgerId: 'ledger-a' }, { ledgerId: undefined }]) {
        assert.throws(() => backend.consentStore({ ...customer, ...bad } as never), TypeError);
        assert.throws(() => backend.jobStore({ ...customer, ...bad } as never), TypeError);
      }
    });

    // Atomicity, concurrency, and failures.

    await withBackend('rolls back an install whose receipt cannot be saved, so neither table changes', async (backend) => {
      const store = backend.consentStore();
      await store.install(submission('shared-id'));
      // The receipt's submission ID is taken, so the second install fails as a whole.
      const failed = await store.install(submission('shared-id', { participantId: 'bob' })).catch((error) => error);
      assert.ok(failed instanceof backend.storeError, String(failed));
      assert.equal(await store.get(scopeOf({ participantId: 'bob' })), undefined, 'the decision was rolled back with the receipt');
      assert.deepEqual(await store.listReceipts({ participantId: 'bob' }), []);
      assert.deepEqual((await store.listCurrent()).map((s) => s.decision.participantId), ['alice']);
    });

    await withBackend('concurrent installs and settles keep revision order and the first outcome', async (backend) => {
      const stores = [backend.consentStore(), backend.consentStore(), backend.consentStore()];
      const revisions = shuffled(Array.from({ length: 30 }, (_, index) => index + 1));
      const results = await Promise.all(revisions.map((revision, index) =>
        stores[index % stores.length].install(submission(`rev-${revision}`, { revision, choice: revision % 2 ? 'accept' : 'withdraw' }))));
      const current = await stores[0].get(scopeOf());
      assert.equal(current?.decision.revision, 30, 'the highest revision is current, whatever order they arrived in');
      assert.equal(current?.submissionId, 'rev-30');
      const installed = revisions.filter((_, index) => results[index]);
      assert.ok(installed.includes(30));
      // Each install that succeeded left exactly one receipt; refused installs left none.
      assert.deepEqual((await stores[0].listReceipts({ participantId: 'alice' })).map((r) => r.submissionId).sort(),
        installed.map((revision) => `rev-${revision}`).sort());

      const outcomes: Confirmation[] = [
        { status: 'confirmed', recordId: 'record-a' }, { status: 'failed' }, { status: 'unknown' }, { status: 'confirmed', recordId: 'record-b' },
      ];
      const settled = await Promise.all(outcomes.map((outcome, index) => stores[index % stores.length].settle(scopeOf(), 'rev-30', outcome)));
      assert.equal(settled.filter(Boolean).length, 1, 'exactly one outcome settles a pending submission');
      assert.deepEqual((await stores[0].get(scopeOf()))?.confirmation, outcomes[settled.indexOf(true)]);
    });

    await withBackend('a failed database never grants permission', async (backend) => {
      const consent = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      await consent.submitDecision(decision());
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])), { permitted: true });
      await backend.exec('DROP TABLE {consent_decisions}');
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'unavailable' }] });
      const failed = await consent.submitDecision(decision({ revision: 2 })).catch((error) => error);
      assert.ok(failed instanceof ConsentStoreError);
      assert.ok(failed.cause instanceof backend.storeError);
    });

    await withBackend('the database rejects invalid rows, and the store refuses rows it cannot trust', async (backend) => {
      const values = (overrides: Partial<Record<string, string>>) => {
        const row: Partial<Record<string, string>> = {
          customer_id: `'${customer.customerId}'`, ledger_id: `'${customer.ledgerId}'`, session_id: "'session-a'",
          participant_id: "'alice'", purpose_id: "'recording'", submission_id: "'raw'", notice_version: "'notice-1'",
          revision: '1', choice: "'accept'", source: "'ledger'", confirmation_status: "'pending'", record_id: 'NULL',
          ...overrides,
        };
        return `INSERT INTO {consent_decisions} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
      };
      for (const invalid of [{ revision: '0' }, { choice: "'maybe'" }, { source: "'unknown'" },
        { confirmation_status: "'confirmed'" }, { confirmation_status: "'failed'", record_id: "'record-1'" }]) {
        await assert.rejects(backend.exec(values(invalid)), Error, JSON.stringify(invalid));
      }
      await assert.rejects(backend.exec(`INSERT INTO {consent_receipts} (submission_id, customer_id, ledger_id, session_id,
        participant_id, purpose_id, confirmation_status, record_id, choice, notice_version)
        VALUES ('r', 'c', '${customer.ledgerId}', 's', 'p', 'u', 'confirmed', 'record', 'accept', 'notice-1')`),
      Error, 'a confirmed receipt keeps only the reference');
      await assert.rejects(backend.exec(`INSERT INTO {recording_starts} (recording_id, customer_id, ledger_id, session_id,
        participant_id, purpose_id, requested_at, outcome)
        VALUES ('x', 'c', '${customer.ledgerId}', 's', 'p', 'u', '2026-11-05T10:00:00.000Z', 'started')`),
      Error, 'a started recording needs its egress ID');

      // A blank notice version passes the database's checks but is not a valid decision.
      await backend.exec(values({ notice_version: "'   '" }));
      const store = backend.consentStore();
      await assert.rejects(store.get(scopeOf()), backend.storeError);
      await assert.rejects(store.listCurrent(), backend.storeError);
      const consent = createConsentClient({ ledger: confirmingLedger, store });
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'unavailable' }] });
    });

    await withBackend('keeps row values out of its errors', async (backend) => {
      const store = backend.consentStore();
      const sentinel = 'jane.doe@example.com';
      await store.install(submission(`${sentinel}-submission`));
      const reused = await store.install(submission(`${sentinel}-submission`, { participantId: sentinel })).catch((error) => error);
      assert.ok(reused instanceof backend.storeError);
      assert.match(String(reused.code), /^SQLITE_CONSTRAINT/);
      assert.ok(!inspect(reused, { depth: 10 }).includes(sentinel), 'neither the SQL parameters nor the driver error are kept');

      await backend.exec('DROP TABLE {consent_decisions}');
      const consent = createConsentClient({ ledger: confirmingLedger, store });
      const failed = await consent.getCurrentDecision({ ...scopeOf(), participantId: sentinel }).catch((error) => error);
      assert.ok(failed instanceof ConsentStoreError);
      assert.ok(failed.cause instanceof backend.storeError);
      assert.ok(!inspect(failed, { depth: 10 }).includes(sentinel));
    });

    await withBackend('finds every decision, receipt, job, and start again after the connection is reopened', async (backend) => {
      const consent = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      await consent.submitDecision(decision());
      await consent.submitDecision(decision({ participantId: 'bob', choice: 'decline' }));
      await backend.jobStore().save(job({ status: 'complete', storageReference: 'recordings/0f8c.mp4' }));
      await backend.jobStore().saveStart(intent(0));

      await backend.reopen();
      const reopened = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      assert.deepEqual(await reopened.checkPermission(permissionFor(['alice'])), { permitted: true });
      assert.deepEqual(await reopened.checkPermission(permissionFor(['bob'])),
        { permitted: false, blocked: [{ participantId: 'bob', reason: 'declined' }] });
      assert.deepEqual((await backend.consentStore().listReceipts({ sessionId: 'session-a' })).map((r) => [r.participantId, r.status]),
        [['alice', 'confirmed'], ['bob', 'confirmed']]);
      assert.deepEqual(await backend.jobStore().list({ room: 'meeting-a' }),
        [job({ status: 'complete', storageReference: 'recordings/0f8c.mp4' })]);
      assert.deepEqual((await backend.jobStore().listUnresolvedStarts()).map((start) => start.recordingId), [recordingIds[0]]);
    });

    // Recording jobs and starts.

    await withBackend('merges job reports: status never moves back, a stop is never cleared, the first file stays', async (backend) => {
      const store = backend.jobStore();
      assert.deepEqual(await store.list({ room: 'meeting-a' }), []);
      await store.save(job());
      assert.deepEqual(await store.list({ room: 'meeting-a' }), [job()]);
      await store.save(job({ status: 'active' }));
      await store.save(job({ status: 'ending', stopRequested: true }));
      await store.save(job({ status: 'active', requestedPath: 'other-report.mp4' }));
      assert.deepEqual(await store.list({ room: 'meeting-a' }), [job({ status: 'ending', stopRequested: true })]);
      await store.save(job({ status: 'complete', storageReference: 'recordings/0f8c.mp4' }));
      await store.save(job({ status: 'failed', storageReference: 'recordings/other.mp4' }));
      assert.deepEqual(await store.list({ room: 'meeting-a' }),
        [job({ status: 'complete', stopRequested: true, storageReference: 'recordings/0f8c.mp4' })]);

      await store.save(job({ egressId: 'EG_2', status: 'active', requestedPath: undefined }));
      await store.save(job({ egressId: 'EG_2', status: 'unrecognized' }));
      assert.equal((await store.list({ room: 'meeting-a' }))[1].status, 'unrecognized');
      await store.save(job({ egressId: 'EG_2', status: 'active' }));
      assert.equal((await store.list({ room: 'meeting-a' }))[1].status, 'active');

      // Room, participant, and purpose keep their first values.
      await store.save(job({ egressId: 'EG_2', room: 'meeting-b', participantId: 'mallory', purposeId: 'other' }));
      assert.deepEqual((await store.list({ room: 'meeting-a', participantId: 'alice' })).map((entry) => entry.egressId), ['EG_1', 'EG_2']);
      assert.deepEqual(await store.list({ room: 'meeting-b' }), []);

      await store.save(job({ egressId: 'EG_3', participantId: 'bob', purposeId: 'transcription' }));
      await store.save(job({ egressId: 'EG_4', room: 'meeting-b', status: 'aborted' }));
      assert.deepEqual((await store.listUnfinished()).map((entry) => entry.egressId), ['EG_2', 'EG_3']);
      assert.deepEqual((await store.listUnfinished({ purposeId: 'recording' })).map((entry) => entry.egressId), ['EG_2']);

      for (const bad of [job({ status: 'paused' as never }), job({ egressId: ' ' }), { ...job(), extra: 1 }]) {
        await assert.rejects(store.save(bad as never), TypeError);
      }
    });

    await withBackend('saves and resolves recording starts, at most one unresolved per participant and room', async (backend) => {
      const store = backend.jobStore();
      const first = intent(0);
      assert.equal(await store.saveStart(first), true);
      assert.equal(await store.saveStart(first), false, 'a recording ID is saved once');
      assert.equal(await store.saveStart(intent(1)), false, 'one unresolved start per participant and room');
      const { requestedPath: _, ...bob } = intent(2, { participantId: 'bob', purposeId: 'transcription' });
      assert.equal(await store.saveStart(bob), true, 'a start without a file path');
      assert.equal(await store.saveStart(intent(3, { room: 'meeting-b' })), true);

      assert.equal(await store.resolveStart(first.recordingId, { outcome: 'started', egressId: 'EG_1' }), true);
      assert.equal(await store.resolveStart(first.recordingId, { outcome: 'not-started' }), false, 'the first outcome stays');
      assert.equal(await store.resolveStart(recordingIds[4], { outcome: 'not-started' }), false);
      assert.equal(await store.saveStart(intent(1)), true);
      assert.equal(await store.resolveStart(recordingIds[1], { outcome: 'unmatched' }), true);
      assert.deepEqual(await store.listStarts({ room: 'meeting-a' }), [
        { ...first, outcome: 'started', egressId: 'EG_1' },
        { ...intent(1), outcome: 'unmatched' },
        { ...bob, outcome: 'requested' },
      ]);
      assert.deepEqual((await store.listUnresolvedStarts()).map((start) => start.recordingId), [recordingIds[2], recordingIds[3]]);
      assert.deepEqual((await store.listUnresolvedStarts({ purposeId: 'recording' })).map((start) => start.recordingId), [recordingIds[3]]);
      await assert.rejects(store.saveStart(intent(4, { requestedAt: '2026-11-05T10:00:04Z' })), TypeError);
      await assert.rejects(store.resolveStart(recordingIds[2], { outcome: 'started' } as never), TypeError);
    });

    await withBackend('concurrent reports and starts keep the merge rules and one unresolved start', async (backend) => {
      const stores = [backend.jobStore(), backend.jobStore(), backend.jobStore()];
      const reports = shuffled([
        job({ status: 'starting' }), job({ status: 'active' }), job({ status: 'ending', stopRequested: true }),
        job({ status: 'complete', storageReference: 'recordings/final.mp4' }), job({ status: 'active' }), job({ status: 'starting' }),
      ]);
      await Promise.all(reports.map((report, index) => stores[index % stores.length].save(report)));
      assert.deepEqual(await stores[0].list({ room: 'meeting-a' }),
        [job({ status: 'complete', stopRequested: true, storageReference: 'recordings/final.mp4' })]);

      const starts = await Promise.all([0, 1, 2, 3, 4, 5].map((index) => stores[index % stores.length].saveStart(intent(index))));
      assert.equal(starts.filter(Boolean).length, 1, 'whichever instance asks, one start is saved');
      assert.equal((await stores[0].listUnresolvedStarts()).length, 1);
    });

    await withBackend('a misrouted report for another customer\'s egress changes nothing', async (backend) => {
      const mine = backend.jobStore();
      const other = backend.jobStore({ ...customer, customerId: 'customer-b' });
      await mine.save(job({ status: 'active' }));
      await other.save(job({ status: 'complete', stopRequested: true, storageReference: 'stolen.mp4' }));
      assert.deepEqual(await mine.list({ room: 'meeting-a' }), [job({ status: 'active' })]);
      assert.deepEqual(await other.list({ room: 'meeting-a' }), []);
      assert.deepEqual(await other.listUnfinished(), []);
      await mine.saveStart(intent(0));
      assert.equal(await other.resolveStart(recordingIds[0], { outcome: 'not-started' }), false);
      assert.deepEqual(await other.listStarts({ room: 'meeting-a' }), []);
      assert.equal((await mine.listStarts({ room: 'meeting-a' }))[0].outcome, 'requested');
    });

    await withBackend('ending a session clears its current decisions and keeps receipts and recording references', async (backend) => {
      const consent = createConsentClient({ ledger: confirmingLedger, store: backend.consentStore() });
      await consent.submitDecision(decision());
      await consent.submitDecision(decision({ sessionId: 'session-b' }));
      await backend.jobStore().save(job({ room: 'session-a', status: 'complete', storageReference: 'recordings/a.mp4' }));
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])), { permitted: true });

      await consent.endSession('session-a');
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'])),
        { permitted: false, blocked: [{ participantId: 'alice', reason: 'missing' }] }, 'no stale decision authorizes capture');
      assert.deepEqual(await consent.checkPermission(permissionFor(['alice'], 'session-b')), { permitted: true }, 'another session is untouched');
      assert.deepEqual((await backend.consentStore().listReceipts({ sessionId: 'session-a' })).map((r) => r.status), ['confirmed']);
      assert.equal((await backend.jobStore().list({ room: 'session-a' }))[0].storageReference, 'recordings/a.mp4');
      // A new meeting with the same session ID starts again at revision 1.
      await consent.submitDecision(decision({ choice: 'decline' }));
      assert.equal((await consent.getCurrentDecision(scopeOf()))?.decision.choice, 'decline');
    });
  });
}
