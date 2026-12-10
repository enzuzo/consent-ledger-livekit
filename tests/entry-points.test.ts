import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));

// Imports an entry point in a child process where livekit-server-sdk (and, if asked, every database
// driver) cannot be found.
async function loadWithoutLiveKit(entry: string, { blockDrivers = false, blockDrizzle = false } = {}): Promise<string[]> {
  const script = `const entry = await import(${JSON.stringify(new URL(entry, `file://${root}`).href)});
    console.log(JSON.stringify(Object.keys(entry).sort()));`;
  const blocks = ['--import', './tests/support/block-livekit.mjs',
    ...(blockDrivers ? ['--import', './tests/support/block-drivers.mjs'] : []),
    ...(blockDrizzle ? ['--import', './tests/support/block-drizzle.mjs'] : [])];
  const { stdout } = await run(process.execPath, ['--import', 'tsx', ...blocks, '--input-type=module', '-e', script], { cwd: root });
  return JSON.parse(stdout);
}

test('the core entry point loads without the optional LiveKit SDK', async () => {
  assert.ok((await loadWithoutLiveKit('src/index.ts')).includes('createConsentClient'));
  await assert.rejects(loadWithoutLiveKit('src/livekit/index.ts'), /Cannot find package livekit-server-sdk/,
    'the LiveKit entry point does need it, which shows the block works');
});

test('the Drizzle entry point loads without LiveKit and without any database driver', async () => {
  assert.deepEqual(await loadWithoutLiveKit('src/drizzle/index.ts', { blockDrivers: true }), [
    'CONSENT_LEDGER_MIGRATIONS_TABLE', 'DrizzleStoreError', 'consentLedgerMigrations', 'createDrizzleConsentStore',
    'createDrizzleRecordingJobStore', 'sqliteTables',
  ]);
  // The core entry point never loads drizzle-orm, so it stays an optional peer.
  assert.ok((await loadWithoutLiveKit('src/index.ts', { blockDrizzle: true })).includes('createConsentClient'));
  await assert.rejects(loadWithoutLiveKit('src/drizzle/index.ts', { blockDrizzle: true }), /Cannot find package drizzle-orm/);
  await assert.rejects(loadWithoutLiveKit('tests/support/storage-backends.ts', { blockDrivers: true }),
    /Cannot find package better-sqlite3/, 'the driver block works');
});
