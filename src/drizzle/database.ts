import { setTimeout as delay } from 'node:timers/promises';
import { is } from 'drizzle-orm';
import { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { nonblank } from '../consent/model.js';
import { sqliteTables, type SqliteTables } from './sqlite-schema.js';

/**
 * A Drizzle SQLite database or transaction from the synchronous better-sqlite3 driver
 * (drizzle-orm/better-sqlite3). Asynchronous SQLite drivers, such as libSQL or Cloudflare D1, are
 * not supported.
 */
export type DrizzleSqliteDatabase = BaseSQLiteDatabase<'sync', any, any, any>;

/** The database the stores accept: a Drizzle SQLite database from a synchronous driver. */
export type DrizzleDatabase = DrizzleSqliteDatabase;

export type DrizzleStoreOptions = {
  /** Your Drizzle database. A transaction works too: the store's own writes then nest inside it as savepoints. */
  db: DrizzleDatabase;
  /** Your ID for the customer that owns the ledger, such as Ledger's owner ID. */
  customerId: string;
  /** The ledger decisions are sent to: the same UUID as the HTTP Ledger client's. */
  ledgerId: string;
};

/**
 * A failed query or an untrustworthy row. Drizzle's own query errors quote the SQL and its
 * parameters, which hold participant IDs and other row values, so only the error code and
 * object names are kept, and neither the driver's nor Drizzle's error is attached.
 */
export class DrizzleStoreError extends Error {
  readonly dialect: 'sqlite';
  /** SQLite's extended result code, such as SQLITE_CONSTRAINT_PRIMARYKEY. */
  readonly code?: string;
  readonly table?: string;
  readonly constraint?: string;

  constructor(message: string, dialect: 'sqlite' = 'sqlite', fields: { code?: string; table?: string; constraint?: string } = {}) {
    super(message);
    this.name = 'DrizzleStoreError';
    this.dialect = dialect;
    if (fields.code !== undefined) this.code = fields.code;
    if (fields.table !== undefined) this.table = fields.table;
    if (fields.constraint !== undefined) this.constraint = fields.constraint;
  }
}

export type CheckedDatabase = { dialect: 'sqlite'; db: DrizzleSqliteDatabase; tables: SqliteTables; customerId: string; ledgerId: string };

// Surrounding spaces are refused, so one customer cannot become two by spelling.
const customerLedgerSchema = z.strictObject({
  customerId: nonblank.refine((value) => value === value.trim()),
  ledgerId: z.uuid(),
});

/** Validates the options and checks the database. */
export function checkedDatabase(options: DrizzleStoreOptions | undefined, storeName: string): CheckedDatabase {
  const db: unknown = options?.db;
  const ids = customerLedgerSchema.safeParse({ customerId: options?.customerId, ledgerId: options?.ledgerId });
  if (!ids.success) {
    throw new TypeError(`${storeName} requires a customerId without surrounding spaces and a ledgerId UUID.`);
  }
  if ((options as { schema?: unknown } | undefined)?.schema !== undefined) {
    throw new TypeError(`${storeName}: schema does not apply to SQLite.`);
  }
  // A ledger has one spelling: lowercase.
  const customerId = ids.data.customerId;
  const ledgerId = ids.data.ledgerId.toLowerCase();
  if (is(db, BaseSQLiteDatabase)) {
    if ((db as unknown as { resultKind?: unknown }).resultKind !== 'sync') {
      throw new TypeError(`${storeName} needs a synchronous SQLite driver, such as better-sqlite3.`);
    }
    return { dialect: 'sqlite', db: db as DrizzleSqliteDatabase, tables: sqliteTables, customerId, ledgerId };
  }
  throw new TypeError(`${storeName} requires a Drizzle SQLite database, such as drizzle(new Database(file)) from drizzle-orm/better-sqlite3.`);
}

const SAFE_NAME = /^[A-Za-z0-9_]{1,63}$/;
// SQLite did not get its lock, and nothing was written (a busy COMMIT is rolled back by the driver).
const SQLITE_BUSY = /^SQLITE_BUSY/;
const ATTEMPTS = 6;

function safeField(error: unknown, field: string): string | undefined {
  const value = typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[field] : undefined;
  return typeof value === 'string' && SAFE_NAME.test(value) ? value : undefined;
}

// The driver's error, which Drizzle wraps in DrizzleQueryError as its cause.
function driverError(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if (safeField(current, 'code') !== undefined) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return error;
}

/**
 * Runs `work`, retrying it when SQLite was busy and wrote nothing, and replaces any other error with
 * a DrizzleStoreError that holds no row values.
 */
export async function attempt<T>(dialect: 'sqlite', work: () => Promise<T> | T): Promise<T> {
  for (let attemptNumber = 1; ; attemptNumber += 1) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof DrizzleStoreError) throw error;
      const cause = driverError(error);
      const code = safeField(cause, 'code');
      if (code !== undefined && SQLITE_BUSY.test(code) && attemptNumber < ATTEMPTS) {
        await delay(10 * 2 ** attemptNumber);
        continue;
      }
      throw new DrizzleStoreError(`SQLite query failed${code ? ` (${code})` : ''}.`, dialect, {
        code,
        table: safeField(cause, 'table'),
        constraint: safeField(cause, 'constraint'),
      });
    }
  }
}
