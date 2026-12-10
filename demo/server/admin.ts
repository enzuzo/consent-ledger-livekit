import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { createAccess } from './access.js';
import { createDemoClient, type DemoClient } from './schema.js';
import { listRecordings } from './bucket.js';
import { runPreflight } from './preflight.js';
import { ConfigError, loadDemoConfig, loadStorageConfig, openSqlite, readNotice } from './context.js';

// Operator commands for the Consent Ledger LiveKit Meeting Application. Run them on the server computer, with the same
// settings as the server; nothing here is reachable from the browser. They open the server's SQLite file
// (CONSENT_LEDGER_SQLITE_PATH) next to the running server, which is safe: SQLite lets one writer at a time
// change the file, and each command is one short statement.
const USAGE = `Usage (npm run meeting-demo:admin -- <command>):
  --preflight                                 Check every server setting against the real services,
                                              read-only: database tables, Consent Ledger, LiveKit, bucket.
  --list-bucket                               List the recording files in the bucket, read-only, with
                                              the meeting and participant each one belongs to.
  --invite host --name <name> [--hours 24]
  --invite participant --name <name> [--participant-id <id>] [--hours 24]
                                              Create an invitation and print its code once.
  --list-invitations                          List invitations, including the host's guest links,
                                              without codes.
  --revoke <participant-id> | --revoke-all    Revoke invitations and the sessions made from them.`;

class UsageError extends Error {}

// The server's database, opened without creating or changing anything, or null when the server has not
// created it yet. (A read-only connection cannot always open a database in WAL mode, so it is not used.)
function openReadOnly(path: string): { client: DemoClient; close(): void } | null {
  if (!existsSync(resolve(path))) return null;
  let sqlite: Database.Database;
  try {
    sqlite = new Database(resolve(path), { fileMustExist: true });
    sqlite.pragma('busy_timeout = 1000');
  } catch {
    throw new ConfigError('Could not open the SQLite database at CONSENT_LEDGER_SQLITE_PATH.');
  }
  return { client: createDemoClient(sqlite), close: () => sqlite.close() };
}

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      options: {
        preflight: { type: 'boolean' },
        'list-bucket': { type: 'boolean' },
        invite: { type: 'string' },
        name: { type: 'string' },
        'participant-id': { type: 'string' },
        hours: { type: 'string' },
        'list-invitations': { type: 'boolean' },
        revoke: { type: 'string' },
        'revoke-all': { type: 'boolean' },
      },
    }));
  } catch {
    throw new UsageError(USAGE);
  }
  const commands = ['preflight', 'list-bucket', 'invite', 'list-invitations', 'revoke', 'revoke-all'] as const;
  const chosen = commands.filter((command) => values[command] !== undefined);
  if (chosen.length !== 1) throw new UsageError(USAGE);
  const [command] = chosen;

  if (command === 'preflight') {
    // Exactly the settings the server reads, so a passing preflight means the server can start.
    const config = loadDemoConfig(process.env);
    await readNotice(config);
    console.log(`Settings are complete. Live media ${config.livekit ? 'on' : 'off'}, recording ${config.recordingEnabled ? 'on' : 'off'}, `
      + `origin ${config.origin}.`);
    const database = openReadOnly(config.sqlitePath);
    let failed = 0;
    try {
      for (const check of await runPreflight(config, database?.client ?? null, { ledgerRecordId: process.env.LEDGER_RECORD_ID?.trim() || undefined })) {
        if (!check.ok) failed += 1;
        console.log(`${check.ok ? 'OK  ' : 'FAIL'} ${check.name}: ${check.detail}`);
      }
    } finally {
      database?.close();
    }
    if (failed > 0) throw new ConfigError(`${failed} check(s) failed. Nothing was changed.`);
    console.log('All checks passed. Nothing was changed.');
    return;
  }

  if (command === 'list-bucket') {
    const config = loadDemoConfig(process.env);
    if (!config.bucketReader) {
      throw new ConfigError('Set CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY and CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET to a key that can list and read the recordings bucket.');
    }
    const { objects, truncated } = await listRecordings(config.bucketReader).catch((error: unknown) => {
      throw new ConfigError(`Could not list the bucket. ${error instanceof Error && error.name === 'BucketError' ? error.message : 'Check the endpoint or region.'}`);
    });
    // Which meeting and participant each file belongs to: only the job records know.
    const owners = new Map<string, string>();
    let database: ReturnType<typeof openReadOnly> = null;
    try {
      database = openReadOnly(config.sqlitePath);
      const rows = database ? await database.client.query(`SELECT session_id, participant_id, status, requested_path, storage_reference
        FROM recording_jobs WHERE customer_id = $1 AND ledger_id = $2`, [config.customerId, config.ledgerId]) : [];
      for (const row of rows) {
        const owner = `${row.participant_id} in ${row.session_id} (${row.status})`;
        for (const key of [row.storage_reference, row.requested_path]) if (typeof key === 'string') owners.set(key, owner);
      }
    } catch {
      console.log('The recording records could not be read, so owners are not shown.');
    } finally {
      database?.close();
    }
    console.log(truncated
      ? `The bucket holds more files than one listing shows; the first ${objects.length} under consent-ledger-demo/ are listed:`
      : `${objects.length} file(s) under consent-ledger-demo/ in the recordings bucket:`);
    for (const item of objects) {
      console.log(`${item.lastModified}  ${String(item.size).padStart(12)} bytes  ${item.key}  ${owners.get(item.key) ?? 'no recording record'}`);
    }
    return;
  }

  // The other commands change invitations. Each is one statement, so they are safe to run while the
  // server is running, for example to issue a new code during a meeting. Opening the file creates it
  // and its tables when the server has not run yet.
  const storage = loadStorageConfig(process.env);
  let sqlite: Database.Database;
  try {
    sqlite = openSqlite(resolve(storage.sqlitePath));
  } catch {
    throw new ConfigError('Could not open the SQLite database at CONSENT_LEDGER_SQLITE_PATH. Check the path and its permissions.');
  }
  try {
    const access = createAccess(createDemoClient(sqlite), storage);
    if (command === 'invite') {
      const role = values.invite;
      if (role !== 'host' && role !== 'participant') throw new UsageError('--invite takes host or participant.');
      if (!values.name) throw new UsageError('--invite needs --name <display name>.');
      const hours = values.hours === undefined ? undefined : Number(values.hours);
      const created = await access.createInvitation({ role, displayName: values.name, participantId: values['participant-id'], hours })
        .catch((error: unknown) => { throw error instanceof TypeError ? new UsageError(error.message) : error; });
      console.log(`Invitation for ${created.role} ${created.displayName}${created.participantId ? ` (participant ID ${created.participantId})` : ''}, `
        + `valid until ${created.expiresAt}. It works once.`);
      console.log('Code, shown only now. Send it privately to that person; never post it in a shared channel or an AI chat:');
      console.log(`  ${created.code}`);
      return;
    }
    if (command === 'list-invitations') {
      for (const item of await access.list()) {
        // A guest is a participant who chooses their own name at sign-in; until then they have none.
        const name = item.guest && !item.redeemed ? '-' : item.displayName;
        console.log(`${(item.guest ? 'guest' : item.role).padEnd(11)} ${(item.participantId ?? '-').padEnd(16)} ${name.padEnd(20)} `
          + `expires ${item.expiresAt} ${item.revoked ? 'revoked' : item.redeemed ? 'used' : 'unused'}`);
      }
      return;
    }
    const count = await access.revoke(command === 'revoke-all' ? { all: true } : { participantId: values.revoke! });
    console.log(`Revoked ${count} invitation(s). Their browser sessions end at the next request.`);
  } finally {
    sqlite.close();
  }
}

try {
  await main();
} catch (error: unknown) {
  console.error(error instanceof UsageError || error instanceof ConfigError ? error.message
    : 'The command failed. Database errors are not printed, because they can contain settings or personal data.');
  process.exitCode = 1;
}
