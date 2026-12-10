import type Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { consentLedgerMigrations } from '../../src/drizzle/index.js';

/** A failed application query. Like the integration's stores, it keeps only SQLite's error code, never row values. */
export class DemoStorageError extends Error {
  readonly code?: string;

  constructor(code?: string) {
    super(`The database query failed${code ? ` (${code})` : ''}.`);
    this.name = 'DemoStorageError';
    if (code !== undefined) this.code = code;
  }
}

// SQLite's extended result codes, such as SQLITE_CONSTRAINT_UNIQUE or SQLITE_BUSY.
const SQLITE_CODE = /^SQLITE_[A-Z_]{1,40}$/;

/** The driver's error is replaced, because its message can quote values. */
export function storageError(error: unknown): DemoStorageError {
  if (error instanceof DemoStorageError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  return new DemoStorageError(typeof code === 'string' && SQLITE_CODE.test(code) ? code : undefined);
}

/**
 * The current time as SQLite text: ISO 8601 UTC with milliseconds, the same format as JavaScript's
 * toISOString(), so timestamps compare correctly as text. Every timestamp column holds this format.
 */
export const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/** `NOW` moved by a SQLite date modifier held in a parameter, such as '+24 hours' or '-1 day'. */
export function nowPlus(modifier: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${modifier})`;
}

/**
 * The application's database: one better-sqlite3 connection, with Drizzle on the same connection for the
 * integration's stores. Every statement from outside a transaction waits until no application transaction is
 * open, so nothing else ever runs inside one (see `transaction`).
 */
export type DemoClient = {
  readonly sqlite: Database.Database;
  readonly db: BetterSQLite3Database;
  /** Runs one statement and returns its rows (none for a statement without results). */
  query(text: string, values: unknown[]): Promise<Record<string, unknown>[]>;
  /** Runs `task` in one local transaction: it commits if `task` resolves and rolls back if it throws. */
  transaction<T>(task: (tx: DemoClient) => Promise<T>): Promise<T>;
  /** Runs `task` while no application transaction is open, and keeps transactions out until it settles. */
  exclusive<T>(task: () => Promise<T> | T): Promise<T>;
};

/** Runs `task` in one local transaction: it commits if `task` resolves and rolls back if it throws. */
export type Transact = <T>(task: (tx: DemoClient) => Promise<T>) => Promise<T>;

// $1, $2, ... in the application's statements become SQLite's named parameters @p1, @p2, ..., so a value can
// appear more than once. Booleans are stored as 0 and 1.
function bind(text: string, values: unknown[]): { sql: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = {};
  const sql = text.replace(/\$(\d+)/g, (_match, index: string) => {
    const value = values[Number(index) - 1];
    params[`p${index}`] = value === undefined ? null : typeof value === 'boolean' ? (value ? 1 : 0) : value;
    return `@p${index}`;
  });
  return { sql, params };
}

function run(sqlite: Database.Database, text: string, values: unknown[]): Record<string, unknown>[] {
  try {
    const { sql, params } = bind(text, values);
    const statement = sqlite.prepare(sql);
    if (statement.reader) return statement.all(params) as Record<string, unknown>[];
    statement.run(params);
    return [];
  } catch (error) {
    throw storageError(error);
  }
}

/**
 * The application's client on an open better-sqlite3 connection.
 *
 * Transactions: better-sqlite3 is synchronous and this process has one connection, so a transaction
 * is a span of time on that connection. An async mutex lets one application transaction run at a time, and
 * every statement from outside a transaction (the application's own queries and, through `consentStoreFor`
 * and `recordingJobStoreFor`, the integration's stores) waits for it too, so no other work can slip
 * into an open transaction between two of its statements. The task gets a handle whose statements run
 * at once on the same connection; the integration's Drizzle store created on it opens its own
 * transaction, which better-sqlite3 nests as a savepoint inside this one. A task must not await real
 * I/O (network calls, timers) while the transaction is open: everything else waits for it. The one
 * task in the application (installing a decision with its request link) runs only SQLite statements.
 */
export function createDemoClient(sqlite: Database.Database): DemoClient {
  const db = drizzle({ client: sqlite });
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T> | T): Promise<T> => {
    const result = tail.then(() => task());
    tail = result.then(() => {}, () => {});
    return result;
  };
  const statement = (text: string) => {
    try {
      sqlite.prepare(text).run();
    } catch (error) {
      throw storageError(error);
    }
  };
  const rollback = () => {
    if (!sqlite.inTransaction) return;
    try {
      statement('ROLLBACK');
    } catch {
      // Closing the connection would roll it back; the next BEGIN fails loudly if it is still open.
    }
  };
  const inside: DemoClient = {
    sqlite,
    db,
    query: async (text, values) => run(sqlite, text, values),
    transaction: () => Promise.reject(new TypeError('Application transactions do not nest.')),
    exclusive: async (task) => task(),
  };
  return {
    sqlite,
    db,
    query: (text, values) => exclusive(() => run(sqlite, text, values)),
    transaction: <T>(task: (tx: DemoClient) => Promise<T>) => exclusive(async () => {
      // IMMEDIATE takes SQLite's write lock now, so a statement inside cannot fail as busy halfway through.
      statement('BEGIN IMMEDIATE');
      let result: T;
      try {
        result = await task(inside);
      } catch (error) {
        rollback();
        throw error;
      }
      // COMMIT is synchronous: when it returns, the transaction is committed. If it fails (for example
      // a full disk), SQLite either rolled it back already or left it open, and then it is rolled back
      // here. The caller still reads the outcome back from the rows (committedAfterAll in sessions.ts),
      // which also covers an error reported after a commit.
      try {
        statement('COMMIT');
      } catch (error) {
        rollback();
        throw error;
      }
      return result;
    }),
    exclusive,
  };
}

/** Transactions on the application's client. */
export function transactions(client: DemoClient): Transact {
  return (task) => client.transaction(task);
}

export const MEETING_DEMO_TABLES = [
  'meeting_demo_invitations',
  'meeting_demo_access',
  'meeting_demo_meetings',
  'meeting_demo_requests',
] as const;

/**
 * The tables this application owns, as SQLite DDL. The server applies it at startup after the
 * integration's migrations (see `prepareDatabase`). It only creates what is missing, so it can run
 * again, and it never drops or changes anything, including the integration's own tables.
 *
 * Types: IDs and timestamps are TEXT (timestamps as ISO 8601 UTC with milliseconds, see `NOW`),
 * booleans are INTEGER 0 or 1, and the meeting roster is TEXT holding a JSON array.
 *
 * meeting_demo_requests keeps each decision request's choice, revision, and notice version for
 * the report. The integration's consent_receipts drops the choice and notice version once Consent Ledger
 * confirms a receipt and never stores the revision; this application's copy is its own retention
 * decision, and it needs the same review as the integration's tables.
 */
export function meetingDemoSchemaSql(): string {
  return `-- Consent Ledger LiveKit Meeting Application tables
-- Invitation codes are stored only as SHA-256 hashes; each can be exchanged once. A guest invitation's
-- holder chooses their own name at sign-in and joins the open meeting.
CREATE TABLE IF NOT EXISTS meeting_demo_invitations (
  invitation_id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  code_sha256 TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('host', 'participant')),
  participant_id TEXT,
  display_name TEXT NOT NULL,
  guest INTEGER NOT NULL DEFAULT 0 CHECK (guest IN (0, 1)),
  expires_at TEXT NOT NULL,
  redeemed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  CHECK ((role = 'participant') = (participant_id IS NOT NULL))
);

-- Browser sessions: the cookie holds a random token, and only its SHA-256 hash is stored here.
CREATE TABLE IF NOT EXISTS meeting_demo_access (
  token_sha256 TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL REFERENCES meeting_demo_invitations (invitation_id),
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW})
);

-- Meetings and their lifecycle. The session ID is generated by the server and never reused.
CREATE TABLE IF NOT EXISTS meeting_demo_meetings (
  customer_id TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'closing', 'closed', 'needs-attention')),
  roster TEXT NOT NULL CHECK (json_valid(roster) AND json_type(roster) = 'array'),
  purpose_id TEXT NOT NULL,
  notice_version TEXT NOT NULL,
  notice_text TEXT NOT NULL,
  recording_enabled INTEGER NOT NULL CHECK (recording_enabled IN (0, 1)),
  recording_on INTEGER NOT NULL DEFAULT 0 CHECK (recording_on IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  closing_at TEXT,
  closed_at TEXT,
  PRIMARY KEY (customer_id, ledger_id, session_id)
);
-- At most one meeting is open or ending at a time for each customer and ledger.
CREATE UNIQUE INDEX IF NOT EXISTS meeting_demo_meetings_active_idx
  ON meeting_demo_meetings (customer_id, ledger_id) WHERE status IN ('open', 'closing');

-- Decision requests, saved before the integration sees them. A request ID is the browser's
-- duplicate-click key; a revision can be claimed by only one request that may still be saved.
CREATE TABLE IF NOT EXISTS meeting_demo_requests (
  customer_id TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  purpose_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  notice_version TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  choice TEXT NOT NULL CHECK (choice IN ('accept', 'decline', 'withdraw')),
  state TEXT NOT NULL CHECK (state IN ('submitting', 'saved', 'not-saved', 'unknown')),
  reason TEXT,
  submission_id TEXT UNIQUE,
  received_at TEXT NOT NULL DEFAULT (${NOW}),
  PRIMARY KEY (customer_id, ledger_id, session_id, participant_id, request_id),
  FOREIGN KEY (customer_id, ledger_id, session_id)
    REFERENCES meeting_demo_meetings (customer_id, ledger_id, session_id),
  CHECK ((state = 'saved') = (submission_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS meeting_demo_requests_revision_idx
  ON meeting_demo_requests (customer_id, ledger_id, session_id, participant_id, purpose_id, revision)
  WHERE state IN ('submitting', 'saved');
`;
}

/** Creates the integration's tables (its own Drizzle migrations), then the application's. Safe to run on every start. */
export function prepareDatabase(sqlite: Database.Database): void {
  try {
    migrate(drizzle({ client: sqlite }), consentLedgerMigrations());
    sqlite.exec(meetingDemoSchemaSql());
  } catch (error) {
    throw storageError(error);
  }
}
