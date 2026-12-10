import { randomUUID } from 'node:crypto';
import { EgressClient, RoomServiceClient } from 'livekit-server-sdk';
import { createHttpLedgerClient } from '../../src/index.js';
import { MEETING_DEMO_TABLES, type DemoClient } from './schema.js';
import { BucketError, checkReadAccess, listRecordings } from './bucket.js';
import type { DemoConfig } from './context.js';

/** One read-only check. `detail` never contains a setting's value, a token, or an ID. */
export type PreflightCheck = { name: string; ok: boolean; detail: string };

const API_OPTIONS = { requestTimeout: 15, failover: false };

// The integration's tables and the application's, all of which the server creates when it opens the database.
const NEEDED = ['consent_decisions', 'consent_receipts', 'recording_jobs', 'recording_starts', ...MEETING_DEMO_TABLES];

/**
 * Checks that the real services the server will use are reachable with these settings, without
 * changing anything (`client` is the server's database, or null before the server created it): no room, recording, or Consent Ledger record is created. It cannot check that
 * LiveKit can upload to the bucket; only a real recording shows that.
 */
export async function runPreflight(config: DemoConfig, client: DemoClient | null, options: { ledgerRecordId?: string } = {}): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  const check = async (name: string, task: () => Promise<string>, failure: string) => {
    try {
      checks.push({ name, ok: true, detail: await task() });
    } catch (error) {
      checks.push({ name, ok: false, detail: error instanceof PreflightProblem ? error.message : failure });
    }
  };

  await check('Database tables', async () => {
    if (!client) return 'Not checked: the SQLite file does not exist yet. The server creates it and its tables when it starts.';
    const rows = await client.query(`SELECT name FROM sqlite_master WHERE type = 'table'`, []);
    const present = new Set(rows.map((row) => row.name));
    const missing = NEEDED.filter((table) => !present.has(table));
    if (missing.length > 0) throw new PreflightProblem(`Missing: ${missing.join(', ')}. The server creates them when it starts.`);
    return `All ${NEEDED.length} tables exist.`;
  }, 'Could not read the SQLite database at CONSENT_LEDGER_SQLITE_PATH.');

  await check('Consent Ledger read access', async () => {
    if (!options.ledgerRecordId) {
      return 'Not checked: set LEDGER_RECORD_ID to an existing record for a read-only check. The first decision will show it.';
    }
    const ledger = createHttpLedgerClient({ baseUrl: config.ledgerUrl, ledgerId: config.ledgerId, readToken: config.readToken, timeoutMs: 10_000 });
    const result = await ledger.readRecord(options.ledgerRecordId);
    if (result.status !== 'found') throw new PreflightProblem('LEDGER_RECORD_ID was not found in this ledger. Use an existing record.');
    return 'The read token can read the reference record.';
  }, 'Could not read from Consent Ledger. Check LEDGER_BASE_URL, LEDGER_ID, and LEDGER_READ_TOKEN.');

  if (!config.livekit) {
    checks.push({ name: 'LiveKit', ok: true, detail: 'Not checked: live media is off (CONSENT_LEDGER_DEMO_MEDIA_ENABLED).' });
  } else {
    const { apiUrl, apiKey, apiSecret } = config.livekit;
    // Asks for a room name that never exists, so nothing is listed, created, or changed.
    await check('LiveKit server and API key', async () => {
      await new RoomServiceClient(apiUrl, apiKey, apiSecret, API_OPTIONS).listRooms([`consent-ledger-preflight-${randomUUID()}`]);
      return 'LIVEKIT_URL answers and accepts LIVEKIT_API_KEY and LIVEKIT_API_SECRET.';
    }, 'LiveKit refused or did not answer. Check LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET.');
    if (config.recordingEnabled) {
      await check('LiveKit recording (Egress) API', async () => {
        await new EgressClient(apiUrl, apiKey, apiSecret, API_OPTIONS).listEgress({ roomName: `consent-ledger-preflight-${randomUUID()}` });
        return 'The API key can use Egress. Uploading to LIVEKIT_EGRESS_S3_BUCKET is not checked: only a real recording shows it.';
      }, 'LiveKit refused the Egress API. Check that Egress is available in this LiveKit project.');
    }
  }
  if (config.bucketReader) {
    const reader = config.bucketReader;
    await check('Recordings bucket (read key)', async () => {
      try {
        const { objects, truncated } = await listRecordings(reader);
        // Asks for a file that does not exist, so nothing is downloaded.
        await checkReadAccess(reader);
        return `The read key can list and read the bucket: ${truncated ? 'more than ' : ''}${objects.length} recording file(s) under consent-ledger-demo/.`;
      } catch (error) {
        // The provider's error code, such as AccessDenied or NoSuchBucket, says what to fix and holds no secret.
        if (error instanceof BucketError) {
          throw new PreflightProblem(`${error.message} Check the bucket name and that CONSENT_LEDGER_DEMO_BUCKET_READ_* can list and read it.`);
        }
        throw error;
      }
    }, 'The bucket did not answer. Check LIVEKIT_EGRESS_S3_ENDPOINT or LIVEKIT_EGRESS_S3_REGION.');
  }
  return checks;
}

class PreflightProblem extends Error {}
