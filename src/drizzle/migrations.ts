import { fileURLToPath } from 'node:url';

/** The table Drizzle's migrator records the integration's migrations in, apart from your application's own. */
export const CONSENT_LEDGER_MIGRATIONS_TABLE = '__consent_ledger_migrations';

export type ConsentLedgerMigrationConfig = {
  migrationsFolder: string;
  migrationsTable: string;
};

/**
 * Settings for Drizzle's migrator that apply the integration's own SQLite migrations, shipped with the package:
 *
 *   import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
 *   migrate(db, consentLedgerMigrations());
 *
 * They are recorded in their own table, so they never mix with your application's migrations.
 */
export function consentLedgerMigrations(dialect: 'sqlite' = 'sqlite'): ConsentLedgerMigrationConfig {
  if (dialect !== 'sqlite') throw new TypeError("The integration's migrations are for SQLite.");
  // drizzle/ sits beside dist/ in the package and beside src/ in the repository.
  const migrationsFolder = fileURLToPath(new URL('../../drizzle/sqlite', import.meta.url));
  return { migrationsFolder, migrationsTable: CONSENT_LEDGER_MIGRATIONS_TABLE };
}
