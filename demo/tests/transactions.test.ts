import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { consentStoreFor, openSqlite } from '../server/context.js';
import { DemoStorageError, createDemoClient, type DemoClient } from '../server/schema.js';

// The transactions that install a decision together with its request link, on one SQLite connection.
const storage = { customerId: 'demo-customer', ledgerId: '55555555-5555-4555-8555-555555555555', sqlitePath: ':memory:' };

function open(): { sqlite: Database.Database; client: DemoClient } {
  const sqlite = openSqlite(':memory:');
  sqlite.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT UNIQUE)');
  return { sqlite, client: createDemoClient(sqlite) };
}

const ids = async (client: DemoClient) => (await client.query('SELECT id FROM notes ORDER BY id', [])).map((row) => row.id);

function installation(revision: number, choice: 'accept' | 'withdraw' = 'accept') {
  return {
    submissionId: randomUUID(),
    decision: { sessionId: 'consent-ledger-meeting-test', participantId: 'alice', purposeId: 'meeting-recording', noticeVersion: 'v1', revision, choice },
    source: 'ledger' as const,
    confirmation: { status: 'pending' as const },
  };
}

test('a transaction commits every statement of a task that resolves, and returns its result', async () => {
  const { sqlite, client } = open();
  try {
    const result = await client.transaction(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES ($1)', [1]);
      await tx.query('INSERT INTO notes (id) VALUES ($1)', [2]);
      return 'done';
    });
    assert.equal(result, 'done');
    assert.deepEqual(await ids(client), [1, 2]);
    assert.equal(sqlite.inTransaction, false);
  } finally {
    sqlite.close();
  }
});

test('a task that throws is rolled back and its error is passed on', async () => {
  const { sqlite, client } = open();
  try {
    const failure = new Error('the task failed');
    await assert.rejects(client.transaction(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES ($1)', [1]);
      throw failure;
    }), (error) => error === failure);
    assert.deepEqual(await ids(client), []);
    assert.equal(sqlite.inTransaction, false);
  } finally {
    sqlite.close();
  }
});

test('transactions run one at a time, and a statement from outside waits until the open one ends', async () => {
  const { sqlite, client } = open();
  try {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = client.transaction(async (tx) => {
      order.push('first begins');
      await tx.query('INSERT INTO notes (id) VALUES (1)', []);
      await held;
      order.push('first ends');
      throw new Error('roll the first one back');
    });
    const second = client.transaction(async (tx) => {
      order.push('second begins');
      await tx.query('INSERT INTO notes (id) VALUES (2)', []);
    });
    // A write from outside the open transaction is not part of it, so the rollback cannot undo it.
    const outside = client.query('INSERT INTO notes (id) VALUES (3)', []).then(() => order.push('outside ran'));
    await delay(20);
    assert.deepEqual(order, ['first begins'], 'nothing else ran while the first transaction was open');
    release();
    await assert.rejects(first, /roll the first one back/);
    await Promise.all([second, outside]);
    assert.deepEqual(order, ['first begins', 'first ends', 'second begins', 'outside ran']);
    assert.deepEqual(await ids(client), [2, 3]);
  } finally {
    sqlite.close();
  }
});

test("the integration's SQLite store nests inside an application transaction as a savepoint, and commits or rolls back with it", async () => {
  const { sqlite, client } = open();
  try {
    const store = consentStoreFor(storage, client);
    const scope = { sessionId: 'consent-ledger-meeting-test', participantId: 'alice', purposeId: 'meeting-recording' };
    await assert.rejects(client.transaction(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES (1)', []);
      assert.equal(await consentStoreFor(storage, tx).install(installation(1)), true);
      throw new Error('roll back both');
    }), /roll back both/);
    assert.equal(await store.get(scope), undefined, 'the decision was rolled back with the transaction');
    assert.deepEqual(await ids(client), []);

    const next = installation(1);
    await client.transaction(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES (1)', []);
      assert.equal(await consentStoreFor(storage, tx).install(next), true);
      // A revision that is not newer installs nothing, and leaves the transaction usable.
      assert.equal(await consentStoreFor(storage, tx).install(installation(1)), false);
    });
    assert.equal((await store.get(scope))?.submissionId, next.submissionId);
    assert.deepEqual(await ids(client), [1]);
    assert.equal(sqlite.inTransaction, false);
  } finally {
    sqlite.close();
  }
});

test('a COMMIT that fails is reported with its SQLite code, and the transaction is rolled back', async () => {
  const { sqlite, client } = open();
  try {
    // A deferred foreign key is checked only at COMMIT, which then fails and leaves the transaction open.
    sqlite.exec(`CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)`);
    await assert.rejects(client.transaction(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES (1)', []);
      await tx.query('INSERT INTO children (id, parent) VALUES (1, 42)', []);
    }), (error) => error instanceof DemoStorageError && error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY');
    assert.equal(sqlite.inTransaction, false);
    assert.deepEqual(await ids(client), []);
  } finally {
    sqlite.close();
  }
});

test('driver errors keep only the SQLite code, never row values, and transactions do not nest', async () => {
  const { sqlite, client } = open();
  try {
    await client.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, 'private-value']);
    await assert.rejects(client.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'private-value']), (error: Error) =>
      error instanceof DemoStorageError && (error as DemoStorageError).code === 'SQLITE_CONSTRAINT_UNIQUE' && !error.message.includes('private-value'));
    await assert.rejects(client.transaction((tx) => tx.transaction(async () => 'inner')), TypeError);
    assert.equal(sqlite.inTransaction, false);
  } finally {
    sqlite.close();
  }
});

test('parameters can repeat, booleans are stored as 0 and 1, and statements without results return no rows', async () => {
  const { sqlite, client } = open();
  try {
    assert.deepEqual(await client.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, 'x']), []);
    assert.deepEqual(await client.query('SELECT body, $1 AS a, $1 AS b, $2 AS yes, $3 AS no FROM notes WHERE body = $1', ['x', true, false]),
      [{ body: 'x', a: 'x', b: 'x', yes: 1, no: 0 }]);
  } finally {
    sqlite.close();
  }
});
