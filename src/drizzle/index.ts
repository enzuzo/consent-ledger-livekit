// consent-ledger-livekit/drizzle: the integration's persistent stores on a Drizzle SQLite database you
// supply. It needs drizzle-orm, and never loads a database driver itself: you create the database with
// better-sqlite3.
export {
  DrizzleStoreError,
  type DrizzleDatabase,
  type DrizzleSqliteDatabase,
  type DrizzleStoreOptions,
} from './database.js';
export {
  createDrizzleConsentStore,
  type DrizzleConsentStore,
  type DrizzleConsentStoreOptions,
} from './consent-store.js';
export {
  createDrizzleRecordingJobStore,
  type DrizzleRecordingJobStoreOptions,
} from './recording-jobs.js';
export {
  CONSENT_LEDGER_MIGRATIONS_TABLE,
  consentLedgerMigrations,
  type ConsentLedgerMigrationConfig,
} from './migrations.js';
export { sqliteTables, type SqliteTables } from './sqlite-schema.js';
export type { ConsentReceipt, ConsentReceiptFilter } from '../consent/receipts.js';
