import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzleProxy } from 'drizzle-orm/sqlite-proxy';
import { createConsentClient, type ConsentDecision } from '../../src/index.js';
import {
  DrizzleStoreError,
  createDrizzleConsentStore,
  createDrizzleRecordingJobStore,
  consentLedgerMigrations,
  sqliteTables,
} from '../../src/drizzle/index.js';

const customer = { customerId: 'customer-a', ledgerId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
const scope = { sessionId: 'session-a', participantId: 'alice', purposeId: 'recording' };

function decision(overrides: Partial<ConsentDecision> = {}): ConsentDecision {
  return { ...scope, noticeVersion: 'notice-1', revision: 1, choice: 'accept', ...overrides };
}

const confirmingLedger = {
  source: 'ledger' as const,
  async submitDecision(value: ConsentDecision) { return { status: 'confirmed' as const, recordId: `record-${value.revision}` }; },
};

// A real database file in a temporary folder, removed afterwards.
async function withFile(run: (file: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'consent-ledger-sqlite-'));
  try { await run(join(dir, 'consent-ledger.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function open(file: string, busyTimeoutMs = 5000) {
  const connection = new Database(file);
  connection.pragma('journal_mode = WAL');
  connection.pragma(`busy_timeout = ${busyTimeoutMs}`);
  return { connection, db: drizzle({ client: connection }) };
}

test('SQLite migrations create every table and index on a clean file, and a second run changes nothing', async () => {
  await withFile(async (file) => {
    const { connection, db } = open(file);
    migrate(db, consentLedgerMigrations('sqlite'));
    migrate(db, consentLedgerMigrations('sqlite'));
    const objects = connection.prepare(`SELECT type, name FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__consent_ledger%' ORDER BY type, name`).all();
    assert.deepEqual(objects, [
      ...['consent_receipts_participant_idx', 'consent_receipts_session_idx', 'consent_receipts_unresolved_idx',
        'recording_jobs_participant_idx', 'recording_jobs_session_idx', 'recording_jobs_unfinished_idx',
        'recording_starts_participant_idx', 'recording_starts_session_idx', 'recording_starts_unresolved_idx']
        .map((name) => ({ type: 'index', name })),
      ...['consent_decisions', 'consent_receipts', 'recording_jobs', 'recording_starts'].map((name) => ({ type: 'table', name })),
    ]);
    assert.deepEqual(connection.prepare('SELECT count(*) AS n FROM __consent_ledger_migrations').get(), { n: 1 });
    connection.close();
  });
});

test('SQLite keeps decisions, receipts, and recording references across connections and restarts', async () => {
  await withFile(async (file) => {
    const first = open(file);
    migrate(first.db, consentLedgerMigrations('sqlite'));
    const consent = createConsentClient({ ledger: confirmingLedger, store: createDrizzleConsentStore({ db: first.db, ...customer }) });
    await consent.submitDecision(decision());
    await createDrizzleRecordingJobStore({ db: first.db, ...customer }).save({
      room: 'session-a', participantId: 'alice', egressId: 'EG_1', purposeId: 'recording',
      status: 'complete', stopRequested: false, storageReference: 'recordings/a.mp4' });

    // A second connection, open at the same time, sees the committed rows.
    const second = open(file);
    assert.deepEqual(await createConsentClient({ ledger: confirmingLedger, store: createDrizzleConsentStore({ db: second.db, ...customer }) })
      .checkPermission({ sessionId: 'session-a', purposeId: 'recording', participantIds: ['alice'] }), { permitted: true });
    first.connection.close();
    second.connection.close();

    const reopened = open(file);
    const rows = reopened.db.select().from(sqliteTables.consentReceipts).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].confirmationStatus, 'confirmed');
    assert.equal(rows[0].recordId, 'record-1');
    const jobs = await createDrizzleRecordingJobStore({ db: reopened.db, ...customer }).list({ room: 'session-a' });
    assert.equal(jobs[0].storageReference, 'recordings/a.mp4');
    reopened.connection.close();
  });
});

test('several connections writing to one SQLite file at once keep revision order and one unresolved start', async () => {
  await withFile(async (file) => {
    const setup = open(file);
    migrate(setup.db, consentLedgerMigrations('sqlite'));
    setup.connection.close();

    const workers = 4;
    const revisions = Array.from({ length: 80 }, (_, index) => index + 1);
    const recordingIds = Array.from({ length: workers * 3 }, () => randomUUID());
    const results = await Promise.all(Array.from({ length: workers }, (_, worker) => new Promise<{
      installs: { revision: number; installed: boolean | string }[]; starts: (boolean | string)[];
    }>((resolve, reject) => {
      const thread = new Worker(new URL('../support/sqlite-writer.mjs', import.meta.url), {
        workerData: {
          file, ...customer,
          // Each worker installs every fourth revision, so they interleave.
          revisions: revisions.filter((revision) => revision % workers === worker),
          recordingIds: recordingIds.slice(worker * 3, worker * 3 + 3),
        },
      });
      thread.once('message', resolve);
      thread.once('error', reject);
    })));

    const installs = results.flatMap((result) => result.installs);
    assert.deepEqual(installs.filter((entry) => typeof entry.installed === 'string'), [], 'no write failed under contention');
    const check = open(file);
    const store = createDrizzleConsentStore({ db: check.db, ...customer });
    assert.equal((await store.get(scope))?.decision.revision, 80);
    // Every successful install left one receipt, and no refused one did.
    const installed = installs.filter((entry) => entry.installed === true).map((entry) => `rev-${entry.revision}`).sort();
    assert.deepEqual((await store.listReceipts({ sessionId: 'session-a' })).map((receipt) => receipt.submissionId).sort(), installed);
    const starts = results.flatMap((result) => result.starts);
    assert.equal(starts.filter((saved) => saved === true).length, 1, 'one unresolved start for the participant');
    assert.deepEqual(starts.filter((saved) => typeof saved === 'string'), []);
    check.connection.close();
  });
});

test('a write that cannot get SQLite\'s lock is retried, and if it never gets it, nothing changes and nothing is permitted', async () => {
  await withFile(async (file) => {
    const writer = open(file, 0);
    migrate(writer.db, consentLedgerMigrations('sqlite'));
    const store = createDrizzleConsentStore({ db: writer.db, ...customer });
    const blocker = open(file, 0).connection;

    // Another connection holds the write lock briefly: the install waits through retries, then succeeds.
    blocker.exec('BEGIN IMMEDIATE');
    setTimeout(() => blocker.exec('COMMIT'), 60);
    assert.equal(await store.install({ submissionId: 's1', decision: decision(), source: 'ledger', confirmation: { status: 'pending' } }), true);

    // Held for longer than every retry: the store reports SQLITE_BUSY and changes nothing.
    blocker.exec('BEGIN IMMEDIATE');
    try {
      const failed = await store.install({ submissionId: 's2', decision: decision({ revision: 2 }), source: 'ledger', confirmation: { status: 'pending' } })
        .catch((error) => error);
      assert.ok(failed instanceof DrizzleStoreError);
      assert.match(String(failed.code), /^SQLITE_BUSY/);
      const settled = await store.settle(scope, 's1', { status: 'confirmed', recordId: 'record-1' }).catch((error) => error);
      assert.ok(settled instanceof DrizzleStoreError, 'a confirmation that cannot be saved is not saved');
    } finally {
      blocker.exec('COMMIT');
    }
    assert.deepEqual(await store.get(scope), {
      submissionId: 's1', decision: decision(), source: 'ledger', confirmation: { status: 'pending' } });
    assert.deepEqual(await createConsentClient({ ledger: confirmingLedger, store })
      .checkPermission({ sessionId: 'session-a', purposeId: 'recording', participantIds: ['alice'] }),
    { permitted: false, blocked: [{ participantId: 'alice', reason: 'unconfirmed' }] });
    blocker.close();
    writer.connection.close();
  });
});

test('SQLite constraints reject values the stores never write', async () => {
  await withFile(async (file) => {
    const { connection, db } = open(file);
    migrate(db, consentLedgerMigrations('sqlite'));
    const insert = (overrides: Record<string, unknown>) => connection.prepare(`INSERT INTO consent_decisions (customer_id, ledger_id,
      session_id, participant_id, purpose_id, submission_id, notice_version, revision, choice, source, confirmation_status)
      VALUES (@customer_id, @ledger_id, 's', 'p', 'u', 'x', 'n', @revision, 'accept', 'ledger', 'pending')`)
      .run({ customer_id: 'c', ledger_id: customer.ledgerId, revision: 1, ...overrides });
    assert.throws(() => insert({ ledger_id: customer.ledgerId.toUpperCase() }), /CHECK constraint failed: consent_decisions_ledger_id_check/);
    assert.throws(() => insert({ ledger_id: 'not-a-uuid' }), /CHECK constraint failed/);
    assert.throws(() => insert({ revision: 'two' }), /CHECK constraint failed: consent_decisions_revision_check/);
    assert.throws(() => insert({ revision: 1.5 }), /CHECK constraint failed: consent_decisions_revision_check/);
    insert({});
    assert.throws(() => insert({}), /UNIQUE constraint failed/);
    assert.throws(() => connection.exec(`INSERT INTO recording_starts (recording_id, customer_id, ledger_id, session_id, participant_id,
      purpose_id, requested_at, outcome) VALUES ('r', 'c', '${customer.ledgerId}', 's', 'p', 'u', '2026-11-05 10:00:00', 'requested')`),
    /requested_at_check/);
    assert.throws(() => connection.exec(`INSERT INTO recording_jobs (egress_id, customer_id, ledger_id, session_id, participant_id,
      purpose_id, status, stop_requested) VALUES ('e', 'c', '${customer.ledgerId}', 's', 'p', 'u', 'active', 2)`), /stop_requested_check/);
    connection.close();
  });
});

test('the Drizzle stores refuse options they cannot honour', () => {
  const memory = drizzle({ client: new Database(':memory:') });
  assert.throws(() => createDrizzleConsentStore({ db: memory, ...customer, schema: 'consent_ledger_livekit' } as never), /schema does not apply to SQLite/);
  const asyncDriver = drizzleProxy(async () => ({ rows: [] }));
  assert.throws(() => createDrizzleConsentStore({ db: asyncDriver as never, ...customer }), /synchronous SQLite driver/);
  assert.throws(() => createDrizzleRecordingJobStore({ db: asyncDriver as never, ...customer }), /synchronous SQLite driver/);
  for (const db of [undefined, {}, new Database(':memory:')]) {
    assert.throws(() => createDrizzleConsentStore({ db: db as never, ...customer }), /requires a Drizzle SQLite database/);
  }
  assert.throws(() => createDrizzleConsentStore({ db: memory, customerId: ' a', ledgerId: customer.ledgerId }), TypeError);
});
