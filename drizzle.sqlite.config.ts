import { defineConfig } from 'drizzle-kit';

// Generates the integration's SQLite migrations (drizzle/sqlite) from the Drizzle table definitions.
// Maintainers only: npm run drizzle:generate. Applications apply them with consentLedgerMigrations('sqlite').
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/drizzle/sqlite-schema.ts',
  out: './drizzle/sqlite',
});
