// A worker thread with its own SQLite connection, so several connections write to one file at once.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDrizzleConsentStore, createDrizzleRecordingJobStore } from '../../src/drizzle/index.js';

type Task = { file: string; customerId: string; ledgerId: string; revisions: number[]; recordingIds: string[] };
const { file, customerId, ledgerId, revisions, recordingIds } = workerData as Task;

const connection = new Database(file);
// No busy timeout, so lock contention reaches the store's own retries too.
connection.pragma('busy_timeout = 0');
const db = drizzle({ client: connection });
const consent = createDrizzleConsentStore({ db, customerId, ledgerId });
const jobs = createDrizzleRecordingJobStore({ db, customerId, ledgerId });

const installs: { revision: number; installed: boolean | string }[] = [];
for (const revision of revisions) {
  const installed = await consent.install({
    submissionId: `rev-${revision}`,
    decision: { sessionId: 'session-a', participantId: 'alice', purposeId: 'recording', noticeVersion: 'notice-1', revision, choice: 'accept' },
    source: 'ledger',
    confirmation: { status: 'pending' },
  }).catch((error: { code?: string }) => `error ${error.code}`);
  installs.push({ revision, installed });
}
const starts: (boolean | string)[] = [];
for (const recordingId of recordingIds) {
  starts.push(await jobs.saveStart({ room: 'session-a', participantId: 'alice', recordingId, purposeId: 'recording',
    requestedAt: new Date().toISOString() }).catch((error: { code?: string }) => `error ${error.code}`));
}
connection.close();
parentPort!.postMessage({ installs, starts });
