import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import type { ReceiptConsentStore } from '../../src/consent/receipts.js';
import {
  DrizzleStoreError,
  createDrizzleConsentStore,
  createDrizzleRecordingJobStore,
  consentLedgerMigrations,
} from '../../src/drizzle/index.js';
import type { RecordingJobStore } from '../../src/livekit/jobs.js';

/** The customer and ledger the stores work for, unless a test says otherwise. */
export const customer = { customerId: 'customer-a', ledgerId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
export type Owner = { customerId: string; ledgerId: string };

/**
 * One store implementation on one database, with fresh, empty tables. The contract tests run the same
 * checks on every backend.
 */
export type StorageBackend = {
  name: string;
  dialect: 'sqlite';
  consentStore(owner?: Owner): ReceiptConsentStore;
  jobStore(owner?: Owner): RecordingJobStore;
  /** Runs SQL directly, bypassing the stores; `{t}` names are replaced by the backend's table names. */
  exec(sql: string): Promise<void>;
  /** The error class the store throws for database failures. */
  storeError: typeof DrizzleStoreError;
  /** Closes the connection and opens a new one to the same database. Stores must be created again. */
  reopen(): Promise<void>;
  close(): Promise<void>;
};

export type BackendKind = { name: string; open(): Promise<StorageBackend> };

// Replaces {consent_decisions} and the like with the backend's (schema-qualified) table names.
const tableNames = (qualify: (name: string) => string) => (sql: string) =>
  sql.replace(/\{([a-z_]+)\}/g, (_, name: string) => qualify(name));

/** A real SQLite database file, migrated with the integration's SQLite migrations. */
export async function sqliteBackend(name = 'Drizzle on SQLite (better-sqlite3)'): Promise<StorageBackend & { file: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'consent-ledger-sqlite-'));
  const file = join(dir, 'consent-ledger.sqlite');
  const open = () => {
    const connection = new Database(file);
    connection.pragma('journal_mode = WAL');
    connection.pragma('busy_timeout = 5000');
    return { connection, db: drizzleSqlite({ client: connection }) };
  };
  let current = open();
  migrateSqlite(current.db, consentLedgerMigrations());

  return {
    name,
    dialect: 'sqlite',
    file,
    consentStore: (owner = customer) => createDrizzleConsentStore({ db: current.db, ...owner }),
    jobStore: (owner = customer) => createDrizzleRecordingJobStore({ db: current.db, ...owner }),
    exec: async (sql) => { current.connection.exec(tableNames((table) => table)(sql)); },
    storeError: DrizzleStoreError,
    async reopen() {
      current.connection.close();
      current = open();
    },
    async close() {
      if (current.connection.open) current.connection.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Every backend: SQLite through Drizzle on a real database file. */
export const backendKinds: BackendKind[] = [
  { name: 'Drizzle on SQLite (better-sqlite3)', open: () => sqliteBackend() },
];
